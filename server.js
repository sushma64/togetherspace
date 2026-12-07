const fs = require("fs");
const multer = require("multer");
require("dotenv").config();

const express = require("express");
const bcrypt = require("bcrypt");
const session = require("express-session");
const connectPgSimple = require("connect-pg-simple");
const crypto = require("crypto");
const pool = require("./db");
const path = require("path");

const app = express();

const PgSession = connectPgSimple(session);

// CREATE NOTIFICATION FOR PARTNER

async function createNotification(spaceId, senderId, type, message) {
    const spaceResult = await pool.query(
        `SELECT owner_id, partner_id
         FROM spaces
         WHERE id = $1`,
        [spaceId]
    );

    if (spaceResult.rows.length === 0) return;

    const space = spaceResult.rows[0];

    const receiverId =
        Number(space.owner_id) === Number(senderId)
            ? space.partner_id
            : space.owner_id;

    if (!receiverId) return;

    await pool.query(
        `INSERT INTO notifications
         (space_id, user_id, sender_id, notification_type, message)
         VALUES ($1, $2, $3, $4, $5)`,
        [spaceId, receiverId, senderId, type, message]
    );
}

// CREATE QUICK AVAILABILITY TABLE

const statusTableReady = pool.query(`
    CREATE TABLE IF NOT EXISTS user_availability (
        id SERIAL PRIMARY KEY,
        space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        availability VARCHAR(30) NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (space_id, user_id)
    )
`);

const upload = multer({
    dest: "uploads/"
});

app.use("/uploads", express.static(path.join(__dirname, "uploads")));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
    session({
        store: new PgSession({
            pool: pool,
            createTableIfMissing: true
        }),
        secret: process.env.SESSION_SECRET,
        resave: false,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            secure: false,
            sameSite: "lax",
            maxAge: 7 * 24 * 60 * 60 * 1000
        }
    })
);

app.use(express.static(path.join(__dirname, "public")));

// REGISTER

app.post("/api/register", async (req, res) => {
    try {
        const { name, email, password } = req.body;

        if (!name || !email || !password) {
            return res.status(400).json({
                success: false,
                message: "All fields are required"
            });
        }

        if (password.length < 8) {
            return res.status(400).json({
                success: false,
                message: "Password must contain at least 8 characters"
            });
        }

        const existingUser = await pool.query(
            "SELECT id FROM users WHERE LOWER(email) = LOWER($1)",
            [email.trim()]
        );

        if (existingUser.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: "Email already registered"
            });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const result = await pool.query(
            `INSERT INTO users (name, email, password)
             VALUES ($1, $2, $3)
             RETURNING id, name, email`,
            [name.trim(), email.trim().toLowerCase(), hashedPassword]
        );

        res.status(201).json({
            success: true,
            message: "Registration successful",
            user: result.rows[0]
        });

    } catch (error) {
        console.error("Registration error:", error.message);

        res.status(500).json({
            success: false,
            message: "Registration failed"
        });
    }
});

// LOGIN

app.post("/api/login", async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required"
            });
        }

        const result = await pool.query(
            "SELECT * FROM users WHERE LOWER(email) = LOWER($1)",
            [email.trim()]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        const user = result.rows[0];

        const validPassword = await bcrypt.compare(
            password,
            user.password
        );

        if (!validPassword) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        req.session.regenerate((error) => {
            if (error) {
                return res.status(500).json({
                    success: false,
                    message: "Login failed"
                });
            }

            req.session.userId = user.id;

            req.session.save((saveError) => {
                if (saveError) {
                    return res.status(500).json({
                        success: false,
                        message: "Login failed"
                    });
                }

                res.json({
                    success: true,
                    message: "Login successful",
                    user: {
                        id: user.id,
                        name: user.name,
                        email: user.email
                    }
                });
            });
        });

    } catch (error) {
        console.error("Login error:", error.message);

        res.status(500).json({
            success: false,
            message: "Login failed"
        });
    }
});

// LOGOUT

app.post("/api/logout", (req, res) => {
    req.session.destroy((error) => {
        if (error) {
            return res.status(500).json({
                success: false,
                message: "Logout failed"
            });
        }

        res.clearCookie("connect.sid");

        res.json({
            success: true,
            message: "Logged out successfully"
        });
    });
});

// GET LOGGED-IN USER

app.get("/api/me", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please log in"
            });
        }

        const result = await pool.query(
            "SELECT id, name, email FROM users WHERE id = $1",
            [req.session.userId]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "User not found"
            });
        }

        res.json({
            success: true,
            user: result.rows[0]
        });

    } catch (error) {
        console.error(error.message);

        res.status(500).json({
            success: false,
            message: "Could not fetch user"
        });
    }
});

// TEST DATABASE

app.get("/api/test-db", async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT current_database()"
        );

        res.json({
            success: true,
            database: result.rows[0].current_database
        });

    } catch (error) {
        console.error(error.message);

        res.status(500).json({
            success: false
        });
    }
});

// CREATE PRIVATE SPACE

app.post("/api/create-space", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please log in first"
            });
        }

        const userId = req.session.userId;

        const existingSpace = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1`,
            [userId]
        );

        if (existingSpace.rows.length > 0) {
            return res.status(400).json({
                success: false,
                message: "You already belong to a space"
            });
        }

        const inviteCode = crypto
            .randomBytes(6)
            .toString("hex")
            .toUpperCase();

        const result = await pool.query(
            `INSERT INTO spaces (owner_id, invite_code)
             VALUES ($1, $2)
             RETURNING id, invite_code`,
            [userId, inviteCode]
        );

        res.status(201).json({
            success: true,
            message: "Your private space has been created!",
            space: result.rows[0]
        });

    } catch (error) {
        console.error("Create space error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not create your space"
        });
    }
});

// JOIN PRIVATE SPACE

app.post("/api/join-space", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please log in first"
            });
        }

        const userId = req.session.userId;
        const { inviteCode } = req.body;

        if (!inviteCode) {
            return res.status(400).json({
                success: false,
                message: "Invitation code is required"
            });
        }

        const existingSpace = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1`,
            [userId]
        );

        if (existingSpace.rows.length > 0) {
            return res.status(400).json({
                success: false,
                message: "You already belong to a space"
            });
        }

        const result = await pool.query(
            `UPDATE spaces
             SET partner_id = $1
             WHERE UPPER(invite_code) = UPPER($2)
             AND partner_id IS NULL
             AND owner_id != $1
             RETURNING id`,
            [userId, inviteCode.trim()]
        );

        if (result.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid invitation code or space is already full"
            });
        }

        res.json({
            success: true,
            message: "You joined the private space successfully!",
            space: result.rows[0]
        });

    } catch (error) {
        console.error("Join space error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not join the space"
        });
    }
});

// GET MY PRIVATE SPACE

app.get("/api/my-space", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please log in first"
            });
        }

        const result = await pool.query(
            `SELECT id, owner_id, partner_id, invite_code, created_at
             FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [req.session.userId]
        );

        if (result.rows.length === 0) {
            return res.json({
                success: true,
                space: null
            });
        }

        res.json({
            success: true,
            space: result.rows[0]
        });

    } catch (error) {
        console.error("My space error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not load your space"
        });
    }
});

// POST TODAY'S UPDATE

app.post("/api/daily-update", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please log in first"
            });
        }

        const { updateText, mood, availability } = req.body;
        const userId = req.session.userId;

        if (!updateText || !mood || !availability) {
            return res.status(400).json({
                success: false,
                message: "Please fill in all fields"
            });
        }

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first"
            });
        }

        const spaceId = spaceResult.rows[0].id;

        const result = await pool.query(
            `INSERT INTO daily_updates
             (space_id, user_id, update_text, mood, availability)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, update_text, mood, availability, created_at`,
            [
                spaceId,
                userId,
                updateText.trim(),
                mood,
                availability
            ]
        );

        res.status(201).json({
            success: true,
            message: "Today's update shared successfully!",
            update: result.rows[0]
        });

    } catch (error) {
        console.error("Daily update error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not share your update"
        });
    }
});

// GET TODAY'S UPDATES

app.get("/api/daily-updates", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please log in first"
            });
        }

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [req.session.userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "You are not connected to a private space"
            });
        }

        const spaceId = spaceResult.rows[0].id;

        const result = await pool.query(
            `SELECT
                daily_updates.id,
                daily_updates.user_id,
                daily_updates.update_text,
                daily_updates.mood,
                daily_updates.availability,
                daily_updates.photo_path,
                daily_updates.created_at,
                users.name
             FROM daily_updates
             JOIN users ON daily_updates.user_id = users.id
             WHERE daily_updates.space_id = $1
             AND daily_updates.created_at::date = CURRENT_DATE
             ORDER BY daily_updates.created_at DESC`,
            [spaceId]
        );

        res.json({
            success: true,
            updates: result.rows
        });

    } catch (error) {
        console.error("Get updates error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not load today's updates"
        });
    }
});

// SEND LITTLE MESSAGE

app.post("/api/send-message", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first"
            });
        }

        const { message } = req.body;

        if (typeof message !== "string" || !message.trim()) {
            return res.status(400).json({
                success: false,
                message: "Message cannot be empty"
            });
        }

        if (message.trim().length > 1000) {
            return res.status(400).json({
                success: false,
                message: "Message must be 1000 characters or fewer"
            });
        }

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [req.session.userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Create or join a space first"
            });
        }

        const spaceId = spaceResult.rows[0].id;

        await pool.query(
            `INSERT INTO little_messages
             (space_id, user_id, message)
             VALUES ($1, $2, $3)`,
            [spaceId, req.session.userId, message.trim()]
        );

        try {
            await createNotification(
                spaceId,
                req.session.userId,
                "message",
                "Your partner sent you a little message ♡"
            );
        } catch (notificationError) {
            console.error(
                "Message notification error:",
                notificationError.message
            );
        }

        res.status(201).json({
            success: true,
            message: "Message sent successfully ❤️"
        });

    } catch (error) {
        console.error("Send message error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not send message"
        });
    }
});

// GET LITTLE MESSAGES

app.get("/api/messages", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first"
            });
        }

        const userId = req.session.userId;

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Create or join a space first"
            });
        }

        const spaceId = spaceResult.rows[0].id;

        await pool.query(
            `UPDATE little_messages
             SET is_read = TRUE,
                 read_at = CURRENT_TIMESTAMP
             WHERE space_id = $1
             AND user_id != $2
             AND is_read = FALSE`,
            [spaceId, userId]
        );

        const result = await pool.query(
            `SELECT
                little_messages.id,
                little_messages.user_id,
                little_messages.message,
                little_messages.created_at,
                little_messages.is_read,
                little_messages.read_at,
                users.name
             FROM little_messages
             JOIN users ON little_messages.user_id = users.id
             WHERE little_messages.space_id = $1
             ORDER BY little_messages.created_at ASC`,
            [spaceId]
        );

        res.json({
            success: true,
            messages: result.rows
        });

    } catch (error) {
        console.error("Get messages error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not load messages"
        });
    }
});

// GET NOTIFICATIONS

app.get("/api/notifications", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const result = await pool.query(
            `SELECT
                notifications.id,
                notifications.notification_type,
                notifications.message,
                notifications.is_read,
                notifications.created_at,
                users.name AS sender_name
             FROM notifications
             LEFT JOIN users
                ON notifications.sender_id = users.id
             WHERE notifications.user_id = $1
             ORDER BY notifications.created_at DESC
             LIMIT 50`,
            [req.session.userId]
        );

        const unreadResult = await pool.query(
            `SELECT COUNT(*) AS unread_count
             FROM notifications
             WHERE user_id = $1
             AND is_read = FALSE`,
            [req.session.userId]
        );

        res.json({
            success: true,
            notifications: result.rows,
            unreadCount: Number(unreadResult.rows[0].unread_count)
        });

    } catch (error) {
        console.error("Get notifications error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load notifications."
        });
    }
});

// MARK NOTIFICATION AS READ

app.post("/api/notifications/:id/read", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const notificationId = Number(req.params.id);

        if (!Number.isInteger(notificationId) || notificationId < 1) {
            return res.status(400).json({
                success: false,
                message: "Invalid notification ID."
            });
        }

        const result = await pool.query(
            `UPDATE notifications
             SET is_read = TRUE
             WHERE id = $1 AND user_id = $2
             RETURNING id`,
            [notificationId, req.session.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Notification not found."
            });
        }

        res.json({
            success: true,
            message: "Notification marked as read."
        });

    } catch (error) {
        console.error("Mark notification read error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to update notification."
        });
    }
});

// ADD SPECIAL DATE

app.post("/api/special-dates", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const userId = req.session.userId;
        const { title, eventDate } = req.body;

        if (
            typeof title !== "string" ||
            !title.trim() ||
            !eventDate
        ) {
            return res.status(400).json({
                success: false,
                message: "Please enter the title and date."
            });
        }

        if (title.trim().length > 100) {
            return res.status(400).json({
                success: false,
                message: "Title must be 100 characters or fewer."
            });
        }

        if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid date."
            });
        }

        const [year, month, day] = eventDate.split("-").map(Number);
        const date = new Date(Date.UTC(year, month - 1, day));

        if (
            date.getUTCFullYear() !== year ||
            date.getUTCMonth() !== month - 1 ||
            date.getUTCDate() !== day
        ) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid date."
            });
        }

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first."
            });
        }

        const result = await pool.query(
            `INSERT INTO special_dates
             (space_id, user_id, title, event_date)
             VALUES ($1, $2, $3, $4)
             RETURNING *`,
            [
                spaceResult.rows[0].id,
                userId,
                title.trim(),
                eventDate
            ]
        );

        res.status(201).json({
            success: true,
            message: "Special date saved successfully! ♡",
            date: result.rows[0]
        });

    } catch (error) {
        console.error("Add special date error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to save special date."
        });
    }
});

// GET SPECIAL DATES

app.get("/api/special-dates", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const userId = req.session.userId;

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first."
            });
        }

        const result = await pool.query(
            `SELECT
                special_dates.id,
                special_dates.user_id,
                special_dates.title,
                special_dates.event_date,
                special_dates.created_at,
                users.name
             FROM special_dates
             JOIN users
                ON special_dates.user_id = users.id
             WHERE special_dates.space_id = $1
             ORDER BY special_dates.event_date ASC`,
            [spaceResult.rows[0].id]
        );

        res.json({
            success: true,
            dates: result.rows
        });

    } catch (error) {
        console.error("Get special dates error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load special dates."
        });
    }
});

// UPLOAD DAILY PHOTO

app.post("/api/upload-photo", upload.single("photo"), async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please select a photo."
            });
        }

        const userId = req.session.userId;

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first."
            });
        }

        const photoPath = "/uploads/" + req.file.filename;

        const result = await pool.query(
            `INSERT INTO daily_updates
             (space_id, user_id, photo_path)
             VALUES ($1, $2, $3)
             RETURNING *`,
            [spaceResult.rows[0].id, userId, photoPath]
        );

        res.status(201).json({
            success: true,
            message: "Photo uploaded successfully! ♡",
            photo: result.rows[0]
        });

    } catch (error) {
        console.error("Photo upload error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to upload photo."
        });
    }
});

// GET DAILY PHOTOS

app.get("/api/photos", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const userId = req.session.userId;

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first."
            });
        }

        const result = await pool.query(
            `SELECT
                daily_updates.id,
                daily_updates.user_id,
                daily_updates.photo_path,
                daily_updates.created_at,
                users.name
             FROM daily_updates
             JOIN users ON daily_updates.user_id = users.id
             WHERE daily_updates.space_id = $1
             AND daily_updates.photo_path IS NOT NULL
             ORDER BY daily_updates.created_at DESC`,
            [spaceResult.rows[0].id]
        );

        res.json({
            success: true,
            photos: result.rows
        });

    } catch (error) {
        console.error("Get photos error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load photos."
        });
    }
});

// UPDATE QUICK AVAILABILITY

app.post("/api/quick-status", async (req, res) => {
    try {
        await statusTableReady;

        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const { availability } = req.body;

        const allowedStatuses = [
            "Free",
            "Busy",
            "Sleeping",
            "Studying",
            "Working"
        ];

        if (!allowedStatuses.includes(availability)) {
            return res.status(400).json({
                success: false,
                message: "Please select a valid status."
            });
        }

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [req.session.userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first."
            });
        }

        const spaceId = spaceResult.rows[0].id;

        await pool.query(
            `INSERT INTO user_availability
                (space_id, user_id, availability, updated_at)
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT (space_id, user_id)
             DO UPDATE SET
                availability = EXCLUDED.availability,
                updated_at = CURRENT_TIMESTAMP`,
            [spaceId, req.session.userId, availability]
        );

        res.json({
            success: true,
            message: "Your status has been updated! ♡"
        });

    } catch (error) {
        console.error("Quick status error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to update your status."
        });
    }
});

// GET QUICK AVAILABILITY

app.get("/api/quick-status", async (req, res) => {
    try {
        await statusTableReady;

        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const spaceResult = await pool.query(
            `SELECT id FROM spaces
             WHERE owner_id = $1 OR partner_id = $1
             LIMIT 1`,
            [req.session.userId]
        );

        if (spaceResult.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please create or join a private space first."
            });
        }

        const result = await pool.query(
            `SELECT
                user_availability.user_id,
                user_availability.availability,
                user_availability.updated_at,
                users.name
             FROM user_availability
             JOIN users
                ON user_availability.user_id = users.id
             WHERE user_availability.space_id = $1
             ORDER BY user_availability.updated_at DESC`,
            [spaceResult.rows[0].id]
        );

        res.json({
            success: true,
            statuses: result.rows
        });

    } catch (error) {
        console.error("Get quick status error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load statuses."
        });
    }
});

// DELETE LITTLE MESSAGES

app.delete("/api/messages/:id", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const messageId = Number(req.params.id);
        const userId = req.session.userId;

        if (!Number.isInteger(messageId) || messageId < 1) {
            return res.status(400).json({
                success: false,
                message: "Invalid message ID."
            });
        }

        const result = await pool.query(
            `DELETE FROM little_messages AS m
             USING spaces AS s
             WHERE m.id = $1
             AND m.user_id = $2
             AND m.space_id = s.id
             AND (s.owner_id = $2 OR s.partner_id = $2)
             RETURNING m.id`,
            [messageId, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Message not found or you cannot delete it."
            });
        }

        res.json({
            success: true,
            message: "Message deleted successfully."
        });

    } catch (error) {
        console.error("Delete message error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not delete message."
        });
    }
});

// DELETE DAILY UPDATES

app.delete("/api/daily-updates/:id", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const updateId = Number(req.params.id);
        const userId = req.session.userId;

        if (!Number.isInteger(updateId) || updateId < 1) {
            return res.status(400).json({
                success: false,
                message: "Invalid update ID."
            });
        }

        const result = await pool.query(
            `DELETE FROM daily_updates AS d
             USING spaces AS s
             WHERE d.id = $1
             AND d.user_id = $2
             AND d.space_id = s.id
             AND (s.owner_id = $2 OR s.partner_id = $2)
             AND d.photo_path IS NULL
             RETURNING d.id`,
            [updateId, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Update not found or you cannot delete it."
            });
        }

        res.json({
            success: true,
            message: "Daily update deleted successfully."
        });

    } catch (error) {
        console.error("Delete update error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not delete daily update."
        });
    }
});

// DELETE SHARED PHOTOS

app.delete("/api/photos/:id", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const photoId = Number(req.params.id);
        const userId = req.session.userId;

        if (!Number.isInteger(photoId) || photoId < 1) {
            return res.status(400).json({
                success: false,
                message: "Invalid photo ID."
            });
        }

        const result = await pool.query(
            `DELETE FROM daily_updates AS d
             USING spaces AS s
             WHERE d.id = $1
             AND d.user_id = $2
             AND d.space_id = s.id
             AND (s.owner_id = $2 OR s.partner_id = $2)
             AND d.photo_path IS NOT NULL
             RETURNING d.id, d.photo_path`,
            [photoId, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Photo not found or you cannot delete it."
            });
        }

        const filename = path.basename(result.rows[0].photo_path);
        const fullPath = path.join(__dirname, "uploads", filename);

        try {
            await fs.promises.unlink(fullPath);
        } catch (fileError) {
            if (fileError.code !== "ENOENT") {
                console.error("Photo file deletion error:", fileError.message);
            }
        }

        res.json({
            success: true,
            message: "Photo deleted successfully."
        });

    } catch (error) {
        console.error("Delete photo error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not delete photo."
        });
    }
});

// DELETE SPECIAL DATES

app.delete("/api/special-dates/:id", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const dateId = Number(req.params.id);
        const userId = req.session.userId;

        if (!Number.isInteger(dateId) || dateId < 1) {
            return res.status(400).json({
                success: false,
                message: "Invalid date ID."
            });
        }

        const result = await pool.query(
            `DELETE FROM special_dates AS d
             USING spaces AS s
             WHERE d.id = $1
             AND d.user_id = $2
             AND d.space_id = s.id
             AND (s.owner_id = $2 OR s.partner_id = $2)
             RETURNING d.id`,
            [dateId, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Special date not found or you cannot delete it."
            });
        }

        res.json({
            success: true,
            message: "Special date deleted successfully."
        });

    } catch (error) {
        console.error("Delete special date error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not delete special date."
        });
    }
});

// DELETE NOTIFICATIONS

app.delete("/api/notifications/:id", async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({
                success: false,
                message: "Please login first."
            });
        }

        const notificationId = Number(req.params.id);
        const userId = req.session.userId;

        if (!Number.isInteger(notificationId) || notificationId < 1) {
            return res.status(400).json({
                success: false,
                message: "Invalid notification ID."
            });
        }

        const result = await pool.query(
            `DELETE FROM notifications
             WHERE id = $1
             AND user_id = $2
             RETURNING id`,
            [notificationId, userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Notification not found."
            });
        }

        res.json({
            success: true,
            message: "Notification deleted successfully."
        });

    } catch (error) {
        console.error("Delete notification error:", error.message);

        res.status(500).json({
            success: false,
            message: "Could not delete notification."
        });
    }
});

// START SERVER

const PORT = process.env.PORT || 5000;

app.listen(PORT, "0.0.0.0", () => {
    console.log(`TogetherSpace running on port ${PORT}`);
});