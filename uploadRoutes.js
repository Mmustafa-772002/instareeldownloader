
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const router = express.Router();

const uploadDirectory = path.join(__dirname, "uploads");

// Create upload folder
if (!fs.existsSync(uploadDirectory)) {
    fs.mkdirSync(uploadDirectory, { recursive: true });
}

// Storage configuration
const storage = multer.diskStorage({

    destination: (req, file, cb) => {
        cb(null, uploadDirectory);
    },

    filename: (req, file, cb) => {
        cb(null, crypto.randomUUID() + ".mp4");
    }

});

// Validate video file
const fileFilter = (req, file, cb) => {

    if (file.mimetype !== "video/mp4") {
        return cb(new Error("Only MP4 videos are allowed"));
    }

    cb(null, true);
};

// Multer configuration
const upload = multer({

    storage: storage,

    fileFilter: fileFilter,

    limits: {
        fileSize: 100 * 1024 * 1024,
        files: 1
    }

});

// POST /api/videos/upload
router.post("/upload", (req, res) => {

    upload.single("video")(req, res, (error) => {

        if (error) {
            return res.status(400).json({
                success: false,
                message: error.message
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please select an MP4 video"
            });
        }

        const videoUrl =
            `${req.protocol}://${req.get("host")}/uploads/${req.file.filename}`;

        return res.status(201).json({

            success: true,

            message: "Video uploaded successfully",

            filename: req.file.filename,

            videoUrl: videoUrl,

            size: req.file.size

        });

    });

});

module.exports = router;
