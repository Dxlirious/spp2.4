const { Pool } = require("pg");

const pool = new Pool({
    host: process.env.PGHOST || "localhost",
    port: Number(process.env.PGPORT || 5432),
    database: process.env.PGDATABASE || "game",
    user: process.env.PGUSER || "game",
    password: process.env.PGPASSWORD || "game_pass"
});

const FIELD_WIDTH = 800;
const FIELD_HEIGHT = 500;

async function initDb() {
    const client = await pool.connect();

    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS pong_players (
                id SERIAL PRIMARY KEY,
                seat VARCHAR(5) NOT NULL UNIQUE CHECK (seat IN ('left', 'right')),
                name VARCHAR(40) NOT NULL,
                color VARCHAR(20) NOT NULL,
                token_hash TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS pong_state (
                id INTEGER PRIMARY KEY,
                left_score INTEGER NOT NULL DEFAULT 0,
                right_score INTEGER NOT NULL DEFAULT 0,
                left_y DOUBLE PRECISION NOT NULL DEFAULT 250,
                right_y DOUBLE PRECISION NOT NULL DEFAULT 250,
                ball_x DOUBLE PRECISION NOT NULL DEFAULT 400,
                ball_y DOUBLE PRECISION NOT NULL DEFAULT 250,
                ball_vx DOUBLE PRECISION NOT NULL DEFAULT 0,
                ball_vy DOUBLE PRECISION NOT NULL DEFAULT 0,
                status VARCHAR(16) NOT NULL DEFAULT 'waiting',
                pause_reason VARCHAR(20),
                winner VARCHAR(5),
                win_score INTEGER NOT NULL DEFAULT 7,
                speed_mode VARCHAR(10) NOT NULL DEFAULT 'normal',
                version INTEGER NOT NULL DEFAULT 1,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        `);

        await client.query(`
            ALTER TABLE pong_state
                ALTER COLUMN status TYPE VARCHAR(16),
                ADD COLUMN IF NOT EXISTS pause_reason VARCHAR(20),
                ADD COLUMN IF NOT EXISTS win_score INTEGER NOT NULL DEFAULT 7,
                ADD COLUMN IF NOT EXISTS speed_mode VARCHAR(10) NOT NULL DEFAULT 'normal',
                ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1
        `);

        await client.query(
            "INSERT INTO pong_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING"
        );

        const { rows } = await client.query(
            "SELECT * FROM pong_state WHERE id = 1"
        );

        return rows[0];
    } finally {
        client.release();
    }
}

module.exports = { pool, initDb, FIELD_WIDTH, FIELD_HEIGHT };
