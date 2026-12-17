const http = require("http");
const fs = require("fs");
const path = require("path");

const { pool, initDb } = require("./db");
const { initGame, attachGameServer, shutdownGame } = require("./game");

const PORT = Number(process.env.PORT || 3000);
const publicDir = path.join(__dirname, "..", "public");

const staticFiles = {
    "/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
    "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
    "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" }
};

const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, {
            "Allow": "GET, HEAD",
            "Content-Type": "text/plain; charset=utf-8"
        });
        return res.end("405 — метод не поддерживается");
    }

    const url = req.url.split("?")[0];

    if (url === "/favicon.ico") {
        res.writeHead(204);
        return res.end();
    }

    if (url === "/health") {
        const body = JSON.stringify({ status: "ok" });
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(req.method === "HEAD" ? undefined : body);
    }

    const entry = staticFiles[url];

    if (!entry) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end(req.method === "HEAD" ? undefined : "404 — страница не найдена");
    }

    fs.readFile(path.join(publicDir, entry.file), (error, data) => {
        if (error) {
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            return res.end("Ошибка чтения файла");
        }

        res.writeHead(200, {
            "Content-Type": entry.type,
            "Cache-Control": "no-store"
        });

        res.end(req.method === "HEAD" ? undefined : data);
    });
});

async function start() {
    const maxAttempts = 15;
    let savedState = null;

    for (let attempt = 1; ; attempt++) {
        try {
            savedState = await initDb();
            break;
        } catch (error) {
            if (attempt >= maxAttempts) {
                console.error("Не удалось подключиться к базе данных:", error.message);
                process.exit(1);
            }

            console.log(
                `База данных недоступна (попытка ${attempt}/${maxAttempts}), повтор через 2 с...`
            );

            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }

    await initGame(savedState);
    attachGameServer(server);

    server.listen(PORT, () => {
        console.log(`Сервер Pong запущен: http://localhost:${PORT}`);
    });
}

let shuttingDown = false;

async function shutdown() {
    if (shuttingDown) {
        return;
    }

    shuttingDown = true;

    try {
        await shutdownGame();
    } catch (error) {
        console.error("Ошибка завершения игры:", error.message);
    }

    server.close(async () => {
        await pool.end();
        process.exit(0);
    });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

start();
