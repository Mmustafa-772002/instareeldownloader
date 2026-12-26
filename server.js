
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const app = express();

// ==========================================
// CONFIGURATION
// ==========================================

const PORT = Number(process.env.PORT) || 3001;

const MOCK_MODE = process.env.DEV_MOCK_VIDEO === "true";

const PYTHON_COMMAND =
    process.env.PYTHON_PATH ||
    (process.platform === "win32" ? "py" : "python3");

// Temporary files expire after 15 minutes.
const FILE_EXPIRY_MS = 15 * 60 * 1000;

// Keep temporary files outside the project directory.
const TEMP_ROOT = path.join(os.tmpdir(), "instareeldownloader");

fs.mkdirSync(TEMP_ROOT, { recursive: true });

// Tracks temporary files available for Android downloads.
const temporaryFiles = new Map();

// ==========================================
// DIRECTORIES
// ==========================================

const uploadDirectory = path.join(__dirname, "uploads");

fs.mkdirSync(uploadDirectory, { recursive: true });

// Keep your existing upload routes.
const uploadRoutes = require("./uploadRoutes");

// ==========================================
// MIDDLEWARE
// ==========================================

app.set("trust proxy", 1);

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "20kb" }));

app.use(
    "/uploads",
    express.static(uploadDirectory, {
        dotfiles: "deny",
        index: false
    })
);

app.use("/api/videos", uploadRoutes);

// ==========================================
// VIDEO TITLE AND FILENAME HELPERS
// ==========================================

function cleanVideoFilename(value) {
    let name = String(value || "")
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
        .replace(/\s+/g, "_")
        .replace(/[. ]+$/g, "")
        .replace(/_+/g, "_")
        .trim()
        .slice(0, 90);

    return name || "Instagram_Reel";
}

// ==========================================
// INSTAGRAM URL VALIDATION
// ==========================================

function isValidInstagramUrl(value) {
    try {
        const url = new URL(value);

        const allowedHosts = [
            "instagram.com",
            "www.instagram.com"
        ];

        return (
            url.protocol === "https:" &&
            allowedHosts.includes(url.hostname) &&
            /^\/(reel|reels|p|tv)\/[A-Za-z0-9_-]+\/?$/.test(
                url.pathname
            )
        );
    } catch {
        return false;
    }
}

// ==========================================
// TEMPORARY FILE CLEANUP
// ==========================================

async function deleteTemporaryFile(id) {
    const entry = temporaryFiles.get(id);

    if (!entry) {
        return;
    }

    // Remove from the registry first.
    temporaryFiles.delete(id);

    try {
        await fs.promises.rm(entry.directory, {
            recursive: true,
            force: true
        });

        console.log("Temporary video deleted:", id);

    } catch (error) {
        console.error(
            "Temporary file cleanup failed:",
            error.message
        );
    }
}

// Periodically delete expired files.
// Files currently being transferred are not deleted by this timer.

const cleanupTimer = setInterval(() => {
    const now = Date.now();

    for (const [id, entry] of temporaryFiles.entries()) {
        if (
            now >= entry.expiresAt &&
            (entry.activeTransfers || 0) === 0
        ) {
            deleteTemporaryFile(id);
        }
    }
}, 30 * 1000);

cleanupTimer.unref();


// ==========================================
// HOME
// ==========================================

app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "Insta Reel Downloader API",
        status: "online",
        health: "/api/health"
    });
});

// ==========================================
// HEALTH CHECK
// ==========================================

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        message: "API is running successfully",
        port: PORT,
        mockMode: MOCK_MODE,
        uploadEnabled: true,
        permanentReelStorage: false,
        temporaryFileExpiryMinutes: 15,
        activeTemporaryFiles: temporaryFiles.size,
        environment: process.env.NODE_ENV || "development"
    });
});

// ==========================================
// INSTAGRAM EMBED
// ==========================================

app.post("/api/reels/embed", async (req, res) => {
    try {
        const { url } = req.body;

        if (!url || !isValidInstagramUrl(url)) {
            return res.status(400).json({
                success: false,
                message: "Please provide a valid Instagram Reel URL"
            });
        }

        const endpoint =
            "https://graph.facebook.com/v27.0/instagram_oembed";

        const params = new URLSearchParams({
            url,
            maxwidth: "540",
            omitscript: "true"
        });

        const response = await fetch(
            `${endpoint}?${params.toString()}`,
            {
                signal: AbortSignal.timeout(20000)
            }
        );

        const data = await response.json();

        if (!response.ok) {
            return res.status(response.status).json({
                success: false,
                message:
                    data.error?.message ||
                    "Instagram could not provide this embed"
            });
        }

        return res.json({
            success: true,
            provider: data.provider_name,
            type: data.type,
            html: data.html
        });

    } catch (error) {
        console.error("Embed error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve Instagram embed"
        });
    }
});

// ==========================================
// CREATE TEMPORARY REEL
// POST /api/reels/download
// ==========================================

app.post("/api/reels/download", (req, res) => {

    const { url } = req.body;

    if (!url || !isValidInstagramUrl(url)) {
        return res.status(400).json({
            success: false,
            message: "Please provide a valid Instagram Reel URL"
        });
    }

    const id = crypto.randomUUID();

    const jobDirectory = path.join(
        TEMP_ROOT,
        `reel-${id}`
    );

    fs.mkdirSync(jobDirectory, { recursive: true });

    const outputTemplate = path.join(
        jobDirectory,
        "video.%(ext)s"
    );



    const args = [
        "-m",
        "yt_dlp",
        "--no-warnings",
        "--no-playlist",

        // Download video and audio, then merge them.
        "--format",
        "bv*+ba/b",

        "--merge-output-format",
        "mp4",

        // Save Instagram metadata alongside the video.
        "--write-info-json",

        "--output",
        outputTemplate,

        // Return the final merged file path.
        "--print",
        "after_move:filepath",

        url
    ];



    console.log("Starting temporary Reel extraction:", id);

    const extractor = spawn(PYTHON_COMMAND, args, {
        windowsHide: true,
        shell: false
    });

    let stdout = "";
    let stderr = "";
    let finished = false;
    let timedOut = false;

    const timeout = setTimeout(() => {
        if (!finished) {
            timedOut = true;
            extractor.kill();
        }
    }, 180000);

    function finishFailure(status, message, details) {
        if (finished) return;

        finished = true;
        clearTimeout(timeout);

        fs.promises.rm(jobDirectory, {
            recursive: true,
            force: true
        }).catch(error => {
            console.error("Temporary cleanup error:", error.message);
        });

        if (!res.headersSent) {
            res.status(status).json({
                success: false,
                message,
                ...(details ? { details } : {})
            });
        }
    }

    extractor.stdout.on("data", data => {
        stdout += data.toString();
    });

    extractor.stderr.on("data", data => {
        stderr += data.toString();
    });

    extractor.on("error", error => {
        finishFailure(
            500,
            "Could not start yt-dlp. Check Python and yt-dlp installation.",
            error.message
        );
    });

    extractor.on("close", code => {

        if (finished) return;

        if (timedOut) {
            return finishFailure(
                504,
                "Reel extraction timed out. Please try again."
            );
        }

        if (code !== 0) {
            return finishFailure(
                422,
                "Could not extract this Reel as an MP4.",
                stderr.slice(-2000)
            );
        }

        const outputLines = stdout
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean);

        const videoPath = outputLines.find(line => {
            try {
                const resolved = path.resolve(line);

                const relative = path.relative(
                    jobDirectory,
                    resolved
                );

                return (
                    relative !== "" &&
                    !relative.startsWith("..") &&
                    !path.isAbsolute(relative) &&
                    fs.existsSync(resolved) &&
                    fs.statSync(resolved).isFile()
                );

            } catch {
                return false;
            }
        });

        if (!videoPath) {
            return finishFailure(
                500,
                "Extraction finished, but the video file was not found."
            );
        }

        const absolutePath = path.resolve(videoPath);
        const stats = fs.statSync(absolutePath);
        // Read metadata generated by yt-dlp.
        let metadata = {};

        const infoJsonPath = path.join(
            jobDirectory,
            `${path.parse(absolutePath).name}.info.json`
        );

        try {
            if (fs.existsSync(infoJsonPath)) {
                metadata = JSON.parse(
                    fs.readFileSync(infoJsonPath, "utf8")
                );
            }
        } catch (error) {
            console.error("Metadata reading failed:", error.message);
        }

        // Instagram Reel caption.
        const caption = String(
            metadata.description || ""
        ).trim();

        // Video title.
        const title = String(
            metadata.title || ""
        ).trim();

        // Use title first, then caption, then a fallback.
        const filenameSource =
            title ||
            caption.split(/\r?\n/)[0] ||
            `Instagram_Reel_${id.slice(0, 8)}`;

        const cleanFilename =
            cleanVideoFilename(filenameSource) + ".mp4";

        if (stats.size <= 0) {
            return finishFailure(
                500,
                "The extracted video file is empty."
            );
        }

        finished = true;
        clearTimeout(timeout);

        const expiresAt = Date.now() + FILE_EXPIRY_MS;

        temporaryFiles.set(id, {
            path: absolutePath,
            directory: jobDirectory,
            filename: cleanFilename,
            title: title || filenameSource,
            caption: caption,
            size: stats.size,
            expiresAt,
            downloading: false,
            activeTransfers: 0
        });

        const downloadUrl =
            `${req.protocol}://${req.get("host")}` +
            `/api/reels/file/${id}`;

        console.log("Temporary Reel ready:", id);
        return res.status(200).json({
            success: true,
            message: "Video extracted successfully",
            title: title || filenameSource,
            caption: caption,
            filename: cleanFilename,
            fileSize: stats.size,
            downloadUrl,
            expiresInSeconds: FILE_EXPIRY_MS / 1000
        });
    });
});

// ==========================================
// DOWNLOAD TEMPORARY REEL
// GET /api/reels/file/:id
// ==========================================


app.get("/api/reels/file/:id", (req, res) => {

    const id = req.params.id;
    const entry = temporaryFiles.get(id);

    if (!entry) {
        return res.status(404).json({
            success: false,
            message: "Temporary video not found. Please extract again."
        });
    }

    if (Date.now() >= entry.expiresAt) {
        if ((entry.activeTransfers || 0) === 0) {
            deleteTemporaryFile(id);
        }

        return res.status(410).json({
            success: false,
            message: "Download link expired. Please extract again."
        });
    }

    if (!fs.existsSync(entry.path)) {
        deleteTemporaryFile(id);

        return res.status(404).json({
            success: false,
            message: "Temporary video file no longer exists."
        });
    }

    const fileSize = entry.size;
    const range = req.headers.range;

    let start = 0;
    let end = fileSize - 1;
    let statusCode = 200;

    if (range) {

        const match = range.match(/bytes=(\d*)-(\d*)/);

        if (!match) {
            return res.status(416).end();
        }

        if (match[1] !== "") {
            start = Number(match[1]);
        }

        if (match[2] !== "") {
            end = Number(match[2]);
        }

        if (
            start > end ||
            start >= fileSize ||
            end >= fileSize
        ) {
            return res.status(416).set({
                "Content-Range": `bytes */${fileSize}`
            }).end();
        }

        statusCode = 206;
    }

    const contentLength = end - start + 1;

    res.status(statusCode);

    res.setHeader("Content-Type", "video/mp4");

    res.setHeader(
        "Content-Disposition",
        `inline; filename="${entry.filename}"; filename*=UTF-8''${encodeURIComponent(entry.filename)}`
    );

    res.setHeader("Accept-Ranges", "bytes");

    res.setHeader("Content-Length", contentLength);

    res.setHeader("Cache-Control", "no-store");

    if (statusCode === 206) {
        res.setHeader(
            "Content-Range",
            `bytes ${start}-${end}/${fileSize}`
        );
    }

    entry.activeTransfers =
        (entry.activeTransfers || 0) + 1;

    let transferReleased = false;

    function releaseTransfer() {

        if (transferReleased) return;

        transferReleased = true;

        entry.activeTransfers = Math.max(
            0,
            (entry.activeTransfers || 0) - 1
        );
    }

    res.on("finish", releaseTransfer);
    res.on("close", releaseTransfer);

    const stream = fs.createReadStream(entry.path, {
        start,
        end
    });

    stream.on("error", error => {

        console.error("Video stream error:", error.message);

        releaseTransfer();

        if (!res.headersSent) {
            res.status(500).json({
                success: false,
                message: "Unable to read temporary video."
            });
        } else {
            res.destroy(error);
        }
    });

    stream.pipe(res);
});

// ==========================================
// OLD RESOLVE ENDPOINT
// ==========================================

app.post("/api/reels/resolve", (req, res) => {
    res.status(410).json({
        success: false,
        message: "Use POST /api/reels/download instead."
    });
});

// ==========================================
// 404
// ==========================================

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Endpoint not found"
    });
});

// ==========================================
// ERROR HANDLER
// ==========================================

app.use((err, req, res, next) => {
    console.error("Server error:", err);

    if (res.headersSent) {
        return next(err);
    }

    res.status(500).json({
        success: false,
        message: "Internal server error"
    });
});

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, "0.0.0.0", () => {
    console.log("--------------------------------");
    console.log("Insta Reel Downloader API");
    console.log(`Server running on port ${PORT}`);
    console.log(`Mock mode: ${MOCK_MODE}`);
    console.log("Permanent Reel storage: DISABLED");
    console.log("Temporary file expiry: 15 minutes");
    console.log("Automatic cleanup: ENABLED");
    console.log("--------------------------------");
});
