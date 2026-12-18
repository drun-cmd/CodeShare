const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes("localhost")
        ? false
        : { rejectUnauthorized: false }
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

async function initDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS shares (
            id VARCHAR(16) PRIMARY KEY,
            code TEXT NOT NULL,
            language VARCHAR(30) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS receive_sessions (
            token VARCHAR(64) PRIMARY KEY,
            share_id VARCHAR(16),
            created_at TIMESTAMPTZ DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL
        )
    `);

    console.log("Database connected");
}

app.get("/api/status", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        res.json({
            online: true,
            service: "CodeShare",
            version: "2.1.0",
            database: "connected"
        });
    } catch (error) {
        res.status(503).json({
            online: false,
            database: "disconnected"
        });
    }
});

// Создание обычной ссылки для передачи кода
app.post("/api/share", async (req, res) => {
    try {
        const { code, language } = req.body;

        if (typeof code !== "string" || !code.trim()) {
            return res.status(400).json({
                error: "Введите код"
            });
        }

        if (Buffer.byteLength(code, "utf8") > 512 * 1024) {
            return res.status(413).json({
                error: "Максимальный размер кода — 512 КБ"
            });
        }

        const id = crypto.randomBytes(6).toString("hex");

        await pool.query(
            `INSERT INTO shares
             (id, code, language, expires_at)
             VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours')`,
            [id, code, String(language || "text").slice(0, 30)]
        );

        res.json({
            id,
            expiresIn: "24 hours"
        });
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Ошибка сохранения кода"
        });
    }
});

// Получение кода по ID
app.get("/api/share/:id", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, code, language, created_at, expires_at
             FROM shares
             WHERE id = $1 AND expires_at > NOW()`,
            [req.params.id]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                error: "Код не найден или срок хранения истёк"
            });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Ошибка получения кода"
        });
    }
});

// Удаление кода
app.delete("/api/share/:id", async (req, res) => {
    try {
        const result = await pool.query(
            "DELETE FROM shares WHERE id = $1 RETURNING id",
            [req.params.id]
        );

        if (!result.rowCount) {
            return res.status(404).json({
                error: "Код не найден"
            });
        }

        res.json({ deleted: true });
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Ошибка удаления"
        });
    }
});

// Создание QR-сессии получателем
app.post("/api/receive-session", async (req, res) => {
    try {
        const token = crypto.randomBytes(24).toString("hex");

        await pool.query(
            `INSERT INTO receive_sessions
             (token, expires_at)
             VALUES ($1, NOW() + INTERVAL '10 minutes')`,
            [token]
        );

        res.json({
            token,
            expiresIn: "10 minutes"
        });
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Не удалось создать QR-сессию"
        });
    }
});

// Отправитель привязывает отправленный код к QR-сессии
app.post("/api/receive-session/:token", async (req, res) => {
    try {
        const { shareId } = req.body;

        if (typeof shareId !== "string") {
            return res.status(400).json({
                error: "Некорректный ID кода"
            });
        }

        const share = await pool.query(
            `SELECT id FROM shares
             WHERE id = $1 AND expires_at > NOW()`,
            [shareId]
        );

        if (!share.rowCount) {
            return res.status(404).json({
                error: "Отправленный код не найден"
            });
        }

        const result = await pool.query(
            `UPDATE receive_sessions
             SET share_id = $1
             WHERE token = $2
               AND expires_at > NOW()
               AND share_id IS NULL
             RETURNING token`,
            [shareId, req.params.token]
        );

        if (!result.rowCount) {
            return res.status(404).json({
                error: "QR-сессия не найдена, истекла или уже использована"
            });
        }

        res.json({
            linked: true
        });
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Ошибка передачи в QR-сессию"
        });
    }
});

// Получатель проверяет, появился ли код
app.get("/api/receive-session/:token", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT share_id
             FROM receive_sessions
             WHERE token = $1 AND expires_at > NOW()`,
            [req.params.token]
        );

        if (!result.rowCount) {
            return res.status(404).json({
                error: "QR-сессия истекла или не найдена"
            });
        }

        res.json({
            shareId: result.rows[0].share_id
        });
    } catch (error) {
        console.error(error);

        res.status(500).json({
            error: "Ошибка проверки QR-сессии"
        });
    }
});

// Удаление просроченных данных
async function cleanup() {
    try {
        await pool.query(
            "DELETE FROM shares WHERE expires_at <= NOW()"
        );

        await pool.query(
            "DELETE FROM receive_sessions WHERE expires_at <= NOW()"
        );
    } catch (error) {
        console.error("Cleanup error:", error.message);
    }
}

async function start() {
    await initDatabase();
    await cleanup();

    setInterval(cleanup, 60 * 60 * 1000);

    app.listen(PORT, "0.0.0.0", () => {
        console.log("CodeShare 2.1 ONLINE");
        console.log("Port:", PORT);
    });
}

start().catch(error => {
    console.error("Startup failed:", error);
    process.exit(1);
});
