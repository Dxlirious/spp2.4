const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const { pool, FIELD_WIDTH, FIELD_HEIGHT } = require("./db");

const PADDLE_WIDTH = 12;
const PADDLE_HEIGHT = 90;
const PADDLE_OFFSET = 24;
const PADDLE_SPEED = 620;
const BALL_RADIUS = 9;
const MAX_BOUNCE_ANGLE = Math.PI / 3;
const TICK_MS = 1000 / 60;
const MAX_SUBSTEP = 1 / 120;
const BROADCAST_EVERY_TICKS = 3;
const SAVE_EVERY_TICKS = 60;
const SERVE_DELAY_MS = 900;
const RESUME_DELAY_MS = 600;
const OFFLINE_CLAIM_MS = 30 * 1000;
const HEARTBEAT_MS = 5000;
const MAX_NAME_LENGTH = 20;

const LEFT_COLOR = "#38bdf8";
const RIGHT_COLOR = "#f97316";

const SPEED_PRESETS = {
    slow: { start: 300, max: 650 },
    normal: { start: 380, max: 850 },
    fast: { start: 480, max: 1000 }
};

const ALLOWED_WIN_SCORES = new Set([5, 7, 11]);

const game = {
    leftScore: 0,
    rightScore: 0,
    leftY: FIELD_HEIGHT / 2,
    rightY: FIELD_HEIGHT / 2,
    leftTarget: FIELD_HEIGHT / 2,
    rightTarget: FIELD_HEIGHT / 2,
    ball: {
        x: FIELD_WIDTH / 2,
        y: FIELD_HEIGHT / 2,
        vx: 0,
        vy: 0
    },
    ballSeq: 1,
    serveWaitMs: 0,
    status: "waiting",
    pauseReason: null,
    winner: null,
    winScore: 7,
    speedMode: "normal",
    version: 1
};

const seats = {
    left: null,
    right: null
};

const room = {
    clients: new Set()
};

let saveInFlight = false;
let savePending = false;
let currentSavePromise = null;
let claimInFlight = false;
let loopTimer = null;
let claimCheckTimer = null;
let heartbeatTimer = null;
let wssInstance = null;

function sha256(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function send(ws, message) {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(message));
    }
}

function broadcast(message) {
    if (room.clients.size === 0) {
        return;
    }

    const data = JSON.stringify(message);

    for (const client of room.clients) {
        if (client.readyState === 1) {
            client.send(data);
        }
    }
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function speedPreset() {
    return SPEED_PRESETS[game.speedMode] || SPEED_PRESETS.normal;
}

function canPlay() {
    return Boolean(seats.left && seats.left.ws && seats.right && seats.right.ws);
}

function isSeatClaimable(seat) {
    const entry = seats[seat];

    if (!entry) {
        return true;
    }

    if (entry.ws || !entry.offlineSince) {
        return false;
    }

    return Date.now() - entry.offlineSince >= OFFLINE_CLAIM_MS;
}

function spectatorCount() {
    let count = 0;

    for (const client of room.clients) {
        if (client.joined && !client.seat) {
            count++;
        }
    }

    return count;
}

function playersPayload() {
    const seatPayload = seat => {
        const entry = seats[seat];

        if (!entry) {
            return null;
        }

        return {
            name: entry.name,
            color: entry.color,
            connected: Boolean(entry.ws),
            claimable: isSeatClaimable(seat)
        };
    };

    return {
        left: seatPayload("left"),
        right: seatPayload("right"),
        spectators: spectatorCount(),
        canClaimSeat: isSeatClaimable("left") || isSeatClaimable("right")
    };
}

function publicState() {
    return {
        field: { width: FIELD_WIDTH, height: FIELD_HEIGHT },
        ball: {
            x: game.ball.x,
            y: game.ball.y,
            radius: BALL_RADIUS,
            seq: game.ballSeq
        },
        paddles: {
            left: game.leftY,
            right: game.rightY
        },
        scores: {
            left: game.leftScore,
            right: game.rightScore
        },
        status: game.status,
        pauseReason: game.pauseReason,
        serving: game.status === "playing" && game.serveWaitMs > 0,
        winner: game.winner,
        winScore: game.winScore,
        speedMode: game.speedMode,
        version: game.version
    };
}

function geometry() {
    return {
        paddleWidth: PADDLE_WIDTH,
        paddleHeight: PADDLE_HEIGHT,
        paddleOffset: PADDLE_OFFSET,
        ballRadius: BALL_RADIUS
    };
}

function broadcastState() {
    broadcast({ type: "state", state: publicState() });
}

function broadcastPlayers() {
    broadcast({ type: "players", players: playersPayload() });
}

function saveState() {
    if (saveInFlight) {
        savePending = true;
        return currentSavePromise;
    }

    saveInFlight = true;
    currentSavePromise = (async () => {
        do {
            savePending = false;

            try {
                await pool.query(
                    `UPDATE pong_state SET
                        left_score = $1,
                        right_score = $2,
                        left_y = $3,
                        right_y = $4,
                        ball_x = $5,
                        ball_y = $6,
                        ball_vx = $7,
                        ball_vy = $8,
                        status = $9,
                        pause_reason = $10,
                        winner = $11,
                        win_score = $12,
                        speed_mode = $13,
                        version = $14,
                        updated_at = now()
                     WHERE id = 1`,
                    [
                        game.leftScore,
                        game.rightScore,
                        game.leftY,
                        game.rightY,
                        game.ball.x,
                        game.ball.y,
                        game.ball.vx,
                        game.ball.vy,
                        game.status,
                        game.pauseReason,
                        game.winner,
                        game.winScore,
                        game.speedMode,
                        game.version
                    ]
                );
            } catch (error) {
                console.error("Не удалось сохранить состояние игры:", error.message);
            }
        } while (savePending);
    })().finally(() => {
        saveInFlight = false;
        currentSavePromise = null;
    });

    return currentSavePromise;
}

function serve(direction, delayMs = SERVE_DELAY_MS) {
    const angle = Math.random() * 0.7 - 0.35;
    const { start } = speedPreset();

    game.ball.x = FIELD_WIDTH / 2;
    game.ball.y = clamp(
        FIELD_HEIGHT / 2 + (Math.random() * 160 - 80),
        BALL_RADIUS,
        FIELD_HEIGHT - BALL_RADIUS
    );
    game.ball.vx = Math.cos(angle) * start * direction;
    game.ball.vy = Math.sin(angle) * start;
    game.ballSeq += 1;
    game.serveWaitMs = delayMs;
}

function resetBallToCenter() {
    game.ball.x = FIELD_WIDTH / 2;
    game.ball.y = FIELD_HEIGHT / 2;
    game.ball.vx = 0;
    game.ball.vy = 0;
    game.ballSeq += 1;
    game.serveWaitMs = 0;
}

function resetMatchFields() {
    game.leftScore = 0;
    game.rightScore = 0;
    game.winner = null;
    game.pauseReason = null;
    game.leftY = FIELD_HEIGHT / 2;
    game.rightY = FIELD_HEIGHT / 2;
    game.leftTarget = FIELD_HEIGHT / 2;
    game.rightTarget = FIELD_HEIGHT / 2;
    game.status = canPlay() ? "playing" : "waiting";

    if (game.status === "playing") {
        serve(Math.random() < 0.5 ? -1 : 1, SERVE_DELAY_MS);
    } else {
        resetBallToCenter();
    }
}

function restartMatch() {
    resetMatchFields();
    saveState();
    broadcastState();
    broadcastPlayers();
}

function updateReadiness() {
    if (game.status === "finished") {
        return;
    }

    if (canPlay()) {
        if (game.status === "waiting") {
            game.version += 1;
            restartMatch();
        } else if (game.status === "paused" && game.pauseReason !== "manual") {
            game.status = "playing";
            game.pauseReason = null;

            if (game.ball.vx === 0 && game.ball.vy === 0) {
                serve(Math.random() < 0.5 ? -1 : 1, RESUME_DELAY_MS);
            } else {
                game.serveWaitMs = Math.max(game.serveWaitMs, RESUME_DELAY_MS);
            }

            saveState();
            broadcastState();
        }
    } else if (game.status === "playing") {
        game.status = "paused";
        game.pauseReason = "disconnect";
        saveState();
        broadcastState();
    } else if (game.status === "paused" && game.pauseReason === "manual") {
        game.pauseReason = "disconnect";
        saveState();
        broadcastState();
    }
}

function movePaddle(current, target, deltaSeconds) {
    const min = PADDLE_HEIGHT / 2;
    const max = FIELD_HEIGHT - PADDLE_HEIGHT / 2;
    const clamped = clamp(target, min, max);
    const difference = clamped - current;
    const step = PADDLE_SPEED * deltaSeconds;

    if (Math.abs(difference) <= step) {
        return clamped;
    }

    return current + Math.sign(difference) * step;
}

function handleGoal(scoringSide) {
    if (scoringSide === "right") {
        game.rightScore += 1;
    } else {
        game.leftScore += 1;
    }

    if (game.leftScore >= game.winScore || game.rightScore >= game.winScore) {
        game.status = "finished";
        game.pauseReason = null;
        game.winner = game.leftScore > game.rightScore ? "left" : "right";
        game.version += 1;
        resetBallToCenter();
    } else {
        serve(scoringSide === "right" ? -1 : 1, SERVE_DELAY_MS);
    }

    saveState();
    broadcastState();
}

function stepPhysics(deltaSeconds) {
    game.leftY = movePaddle(game.leftY, game.leftTarget, deltaSeconds);
    game.rightY = movePaddle(game.rightY, game.rightTarget, deltaSeconds);

    if (game.serveWaitMs > 0) {
        game.serveWaitMs = Math.max(0, game.serveWaitMs - deltaSeconds * 1000);
        return;
    }

    const ball = game.ball;
    const { max: maxSpeed } = speedPreset();

    ball.x += ball.vx * deltaSeconds;
    ball.y += ball.vy * deltaSeconds;

    if (ball.y - BALL_RADIUS < 0) {
        ball.y = BALL_RADIUS;
        ball.vy = Math.abs(ball.vy);
    } else if (ball.y + BALL_RADIUS > FIELD_HEIGHT) {
        ball.y = FIELD_HEIGHT - BALL_RADIUS;
        ball.vy = -Math.abs(ball.vy);
    }

    const leftPlane = PADDLE_OFFSET + PADDLE_WIDTH;
    const leftCollision =
        ball.vx < 0 &&
        ball.x - BALL_RADIUS <= leftPlane &&
        ball.x + BALL_RADIUS >= PADDLE_OFFSET &&
        Math.abs(ball.y - game.leftY) <= PADDLE_HEIGHT / 2 + BALL_RADIUS;

    if (leftCollision) {
        const relative = clamp(
            (ball.y - game.leftY) / (PADDLE_HEIGHT / 2),
            -1,
            1
        );
        const angle = relative * MAX_BOUNCE_ANGLE;
        const speed = Math.min(Math.hypot(ball.vx, ball.vy) * 1.05, maxSpeed);

        ball.x = leftPlane + BALL_RADIUS;
        ball.vx = Math.cos(angle) * speed;
        ball.vy = Math.sin(angle) * speed;
    }

    const rightPlane = FIELD_WIDTH - PADDLE_OFFSET - PADDLE_WIDTH;
    const rightCollision =
        ball.vx > 0 &&
        ball.x + BALL_RADIUS >= rightPlane &&
        ball.x - BALL_RADIUS <= rightPlane + PADDLE_WIDTH &&
        Math.abs(ball.y - game.rightY) <= PADDLE_HEIGHT / 2 + BALL_RADIUS;

    if (rightCollision) {
        const relative = clamp(
            (ball.y - game.rightY) / (PADDLE_HEIGHT / 2),
            -1,
            1
        );
        const angle = relative * MAX_BOUNCE_ANGLE;
        const speed = Math.min(Math.hypot(ball.vx, ball.vy) * 1.05, maxSpeed);

        ball.x = rightPlane - BALL_RADIUS;
        ball.vx = -Math.cos(angle) * speed;
        ball.vy = Math.sin(angle) * speed;
    }

    if (ball.x + BALL_RADIUS < 0) {
        handleGoal("right");
    } else if (ball.x - BALL_RADIUS > FIELD_WIDTH) {
        handleGoal("left");
    }
}

function simulate(deltaSeconds) {
    if (game.status !== "playing") {
        return;
    }

    let remaining = deltaSeconds;

    while (remaining > 0 && game.status === "playing") {
        const step = Math.min(remaining, MAX_SUBSTEP);
        stepPhysics(step);
        remaining -= step;
    }
}

function startLoop() {
    if (loopTimer) {
        return;
    }

    let lastTime = Date.now();
    let ticks = 0;

    loopTimer = setInterval(() => {
        const now = Date.now();
        const delta = Math.min((now - lastTime) / 1000, 0.05);
        lastTime = now;

        if (game.status !== "playing") {
            return;
        }

        simulate(delta);
        ticks++;

        if (ticks % BROADCAST_EVERY_TICKS === 0) {
            broadcastState();
        }

        if (ticks % SAVE_EVERY_TICKS === 0) {
            saveState();
        }
    }, TICK_MS);

    let lastClaimable = false;

    claimCheckTimer = setInterval(() => {
        if (room.clients.size === 0) {
            return;
        }

        const claimable = isSeatClaimable("left") || isSeatClaimable("right");

        if (claimable !== lastClaimable) {
            lastClaimable = claimable;
            broadcastPlayers();
        }
    }, 3000);
}

function bindSeat(seat, player, ws) {
    const existing = seats[seat];

    if (existing && existing.ws && existing.ws !== ws) {
        const oldWs = existing.ws;
        oldWs.replaced = true;
        room.clients.delete(oldWs);
        send(oldWs, {
            type: "replaced",
            message: "Ваша сессия открыта в другой вкладке."
        });
        oldWs.close(4000, "Session moved");
    }

    seats[seat] = {
        id: player.id,
        name: player.name,
        color: player.color,
        ws,
        offlineSince: null
    };
}

async function tryInsertSeat(candidate, name) {
    const color = candidate === "left" ? LEFT_COLOR : RIGHT_COLOR;
    const newToken = crypto.randomBytes(24).toString("hex");

    try {
        const { rows } = await pool.query(
            `INSERT INTO pong_players (seat, name, color, token_hash)
             VALUES ($1, $2, $3, $4)
             RETURNING id, seat, name, color`,
            [candidate, name, color, sha256(newToken)]
        );

        return { player: rows[0], token: newToken, conflict: false };
    } catch (error) {
        if (error.code === "23505" || /duplicate key/i.test(error.message)) {
            return { player: null, token: null, conflict: true };
        }

        throw error;
    }
}

async function handleJoin(ws, message) {
    if (ws.joined || ws.joining) {
        return send(ws, { type: "error", message: "Вы уже в игре." });
    }

    ws.joining = true;

    try {
        const requestedId = Number(message.playerId);
        const token = typeof message.token === "string" ? message.token : "";
        const rawName = String(message.name || "").trim().slice(0, MAX_NAME_LENGTH);

        let player = null;
        let seat = null;
        let issuedToken = null;
        let seatConflict = false;

        if (Number.isInteger(requestedId) && requestedId > 0 && token) {
            const { rows } = await pool.query(
                "SELECT id, seat, name, color FROM pong_players WHERE id = $1 AND token_hash = $2",
                [requestedId, sha256(token)]
            );

            if (rows[0]) {
                player = rows[0];
                seat = player.seat;
            }
        }

        if (!player) {
            if (rawName.length === 0) {
                return send(ws, { type: "error", message: "Введите имя игрока." });
            }

            for (const candidate of ["left", "right"]) {
                if (seats[candidate]) {
                    continue;
                }

                const result = await tryInsertSeat(candidate, rawName);

                if (result.player) {
                    player = result.player;
                    seat = candidate;
                    issuedToken = result.token;
                    break;
                }

                if (result.conflict) {
                    seatConflict = true;
                }
            }
        }

        if (ws.readyState !== 1) {
            if (issuedToken && player) {
                await pool.query("DELETE FROM pong_players WHERE id = $1", [player.id]);
            }
            return;
        }

        if (player) {
            bindSeat(seat, player, ws);
        }

        ws.joined = true;
        ws.seat = player ? seat : null;
        ws.playerId = player ? player.id : null;
        ws.displayName = player ? player.name : rawName;

        room.clients.add(ws);

        if (player) {
            updateReadiness();
        }

        send(ws, {
            type: "joined",
            you: player ? player.id : null,
            seat: player ? seat : null,
            token: issuedToken,
            name: ws.displayName,
            seatConflict,
            state: publicState(),
            players: playersPayload(),
            geometry: geometry()
        });

        broadcastPlayers();
        broadcastState();
    } finally {
        ws.joining = false;
    }
}

async function handleClaimSeat(ws, message) {
    if (!ws.joined) {
        return send(ws, { type: "error", message: "Сначала войдите в игру." });
    }

    if (ws.seat) {
        return send(ws, { type: "error", message: "Вы уже занимаете ракетку." });
    }

    const expectedVersion = Number(message.expectedVersion);

    if (
        !Number.isInteger(expectedVersion) ||
        expectedVersion !== game.version ||
        claimInFlight
    ) {
        return send(ws, {
            type: "conflict",
            reason: "seat_claim_conflict",
            message: "Конфликт: место уже занято другим игроком. Состояние обновлено.",
            state: publicState(),
            players: playersPayload()
        });
    }

    const targetSeat = ["left", "right"].find(s => isSeatClaimable(s));

    if (!targetSeat) {
        return send(ws, {
            type: "conflict",
            reason: "no_claimable_seat",
            message: "Свободных мест сейчас нет.",
            state: publicState(),
            players: playersPayload()
        });
    }

    claimInFlight = true;

    try {
        const previousEntry = seats[targetSeat];
        const playerName = ws.displayName || "Игрок";

        if (previousEntry) {
            await pool.query("DELETE FROM pong_players WHERE id = $1", [previousEntry.id]);
            seats[targetSeat] = null;
        }

        const result = await tryInsertSeat(targetSeat, playerName);

        if (!result.player) {
            return send(ws, {
                type: "conflict",
                reason: "seat_claim_conflict",
                message: "Конфликт: место только что занял другой участник.",
                state: publicState(),
                players: playersPayload()
            });
        }

        if (ws.readyState !== 1) {
            await pool.query("DELETE FROM pong_players WHERE id = $1", [result.player.id]);
            return;
        }

        bindSeat(targetSeat, result.player, ws);
        ws.seat = targetSeat;
        ws.playerId = result.player.id;

        game.version += 1;

        if (previousEntry || game.status === "finished" || game.status === "waiting") {
            resetMatchFields();
        } else {
            updateReadiness();
        }

        await saveState();

        send(ws, {
            type: "joined",
            you: result.player.id,
            seat: targetSeat,
            token: result.token,
            name: result.player.name,
            seatConflict: false,
            state: publicState(),
            players: playersPayload(),
            geometry: geometry()
        });

        broadcastPlayers();
        broadcastState();
    } finally {
        claimInFlight = false;
    }
}

async function handleLeave(ws) {
    if (!ws.joined) {
        return;
    }

    const prevSeat = ws.seat;
    const prevPlayerId = ws.playerId;

    ws.joined = false;
    ws.seat = null;
    ws.playerId = null;
    room.clients.delete(ws);

    if (prevSeat && seats[prevSeat] && seats[prevSeat].id === prevPlayerId) {
        try {
            await pool.query("DELETE FROM pong_players WHERE id = $1", [prevPlayerId]);
            seats[prevSeat] = null;
        } catch (error) {
            console.error("Не удалось освободить место:", error.message);
        }

        if (game.status !== "finished") {
            game.leftScore = 0;
            game.rightScore = 0;
            game.winner = null;
            game.status = "waiting";
            game.pauseReason = null;
            resetBallToCenter();
        }

        game.version += 1;
        await saveState();
    }

    send(ws, { type: "left" });
    broadcastPlayers();
    broadcastState();
}

function handlePaddle(ws, message) {
    if (!ws.joined || !ws.seat) {
        return;
    }

    const y = Number(message.y);

    if (!Number.isFinite(y)) {
        return;
    }

    const clamped = clamp(y, PADDLE_HEIGHT / 2, FIELD_HEIGHT - PADDLE_HEIGHT / 2);

    if (ws.seat === "left") {
        game.leftTarget = clamped;
    } else {
        game.rightTarget = clamped;
    }
}

function applyVersionedMutation(ws, message, reason, mutateFn) {
    if (!ws.joined || !ws.seat) {
        return send(ws, {
            type: "error",
            message: "Изменять состояние матча может только игрок."
        });
    }

    const expectedVersion = Number(message.expectedVersion);

    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        return send(ws, {
            type: "error",
            message: "Не указана версия состояния (expectedVersion)."
        });
    }

    if (expectedVersion !== game.version) {
        return send(ws, {
            type: "conflict",
            reason,
            message: "Конфликт изменений: соперник обновил состояние раньше. Данные синхронизированы.",
            state: publicState(),
            players: playersPayload()
        });
    }

    const errorMessage = mutateFn();

    if (errorMessage) {
        return send(ws, { type: "error", message: errorMessage });
    }

    game.version += 1;
    saveState();
    broadcastState();
    broadcastPlayers();
}

function handleRestart(ws, message) {
    applyVersionedMutation(ws, message, "restart_conflict", () => {
        resetMatchFields();
        return null;
    });
}

function handleTogglePause(ws, message) {
    applyVersionedMutation(ws, message, "pause_conflict", () => {
        if (game.status === "playing") {
            game.status = "paused";
            game.pauseReason = "manual";
            return null;
        }

        if (game.status === "paused" && game.pauseReason === "manual") {
            if (!canPlay()) {
                game.pauseReason = "disconnect";
                return "Нельзя продолжить, пока соперник не в сети.";
            }

            game.status = "playing";
            game.pauseReason = null;
            game.serveWaitMs = Math.max(game.serveWaitMs, RESUME_DELAY_MS);
            return null;
        }

        return "Пауза доступна только во время активной партии.";
    });
}

function handleUpdateSettings(ws, message) {
    applyVersionedMutation(ws, message, "settings_conflict", () => {
        const nextSpeed = message.speedMode;
        const nextWinScore = Number(message.winScore);

        if (nextSpeed === undefined && message.winScore === undefined) {
            return "Не переданы параметры для обновления.";
        }

        if (nextSpeed !== undefined && !Object.prototype.hasOwnProperty.call(SPEED_PRESETS, nextSpeed)) {
            return "Недопустимая скорость мяча.";
        }

        if (message.winScore !== undefined && !ALLOWED_WIN_SCORES.has(nextWinScore)) {
            return "Лимит очков должен быть 5, 7 или 11.";
        }

        if (nextSpeed !== undefined) {
            game.speedMode = nextSpeed;

            const currentSpeed = Math.hypot(game.ball.vx, game.ball.vy);
            if (currentSpeed > 0) {
                const { start, max } = speedPreset();
                const clampedSpeed = clamp(currentSpeed, start, max);
                const ratio = clampedSpeed / currentSpeed;
                game.ball.vx *= ratio;
                game.ball.vy *= ratio;
            }
        }

        if (message.winScore !== undefined) {
            game.winScore = nextWinScore;

            if (
                game.status !== "finished" &&
                (game.leftScore >= game.winScore || game.rightScore >= game.winScore)
            ) {
                game.status = "finished";
                game.pauseReason = null;
                game.winner = game.leftScore >= game.rightScore ? "left" : "right";
                resetBallToCenter();
            }
        }

        return null;
    });
}

function handleDisconnect(ws) {
    room.clients.delete(ws);

    if (ws.replaced || !ws.joined) {
        return;
    }

    if (ws.seat && seats[ws.seat] && seats[ws.seat].ws === ws) {
        seats[ws.seat].ws = null;
        seats[ws.seat].offlineSince = Date.now();
    }

    updateReadiness();
    broadcastPlayers();
    broadcastState();
    saveState();
}

async function initGame(savedState) {
    game.leftScore = savedState.left_score;
    game.rightScore = savedState.right_score;
    game.leftY = savedState.left_y;
    game.rightY = savedState.right_y;
    game.leftTarget = savedState.left_y;
    game.rightTarget = savedState.right_y;
    game.ball.x = savedState.ball_x;
    game.ball.y = savedState.ball_y;
    game.ball.vx = savedState.ball_vx;
    game.ball.vy = savedState.ball_vy;
    game.winScore = ALLOWED_WIN_SCORES.has(savedState.win_score) ? savedState.win_score : 7;
    game.speedMode = Object.prototype.hasOwnProperty.call(SPEED_PRESETS, savedState.speed_mode)
        ? savedState.speed_mode
        : "normal";
    game.version = Number.isInteger(savedState.version) && savedState.version > 0 ? savedState.version : 1;
    game.winner = savedState.winner || null;

    if (savedState.status === "playing") {
        game.status = "paused";
        game.pauseReason = "disconnect";
    } else {
        game.status = savedState.status;
        game.pauseReason = savedState.pause_reason || (savedState.status === "paused" ? "disconnect" : null);
    }

    const { rows } = await pool.query(
        "SELECT id, seat, name, color FROM pong_players"
    );

    const now = Date.now();

    for (const row of rows) {
        seats[row.seat] = {
            id: row.id,
            name: row.name,
            color: row.color,
            ws: null,
            offlineSince: now
        };
    }

    if (!seats.left && !seats.right && game.status !== "finished") {
        game.status = "waiting";
        game.pauseReason = null;
    }

    startLoop();
}

function attachGameServer(server) {
    const wss = new WebSocketServer({
        server,
        maxPayload: 64 * 1024
    });

    wssInstance = wss;

    wss.on("connection", ws => {
        ws.isAlive = true;
        ws.joined = false;
        ws.joining = false;
        ws.replaced = false;
        ws.seat = null;
        ws.playerId = null;
        ws.displayName = "";

        ws.on("pong", () => {
            ws.isAlive = true;
        });

        ws.on("message", data => {
            let message;

            try {
                message = JSON.parse(data.toString());
            } catch {
                return send(ws, { type: "error", message: "Некорректный JSON." });
            }

            if (!message || typeof message !== "object" || Array.isArray(message)) {
                return send(ws, { type: "error", message: "Сообщение должно быть JSON-объектом." });
            }

            const handlers = {
                join: () => handleJoin(ws, message),
                paddle: () => handlePaddle(ws, message),
                restart: () => handleRestart(ws, message),
                toggle_pause: () => handleTogglePause(ws, message),
                update_settings: () => handleUpdateSettings(ws, message),
                claim_seat: () => handleClaimSeat(ws, message),
                leave: () => handleLeave(ws)
            };

            if (!Object.prototype.hasOwnProperty.call(handlers, message.type)) {
                return send(ws, { type: "error", message: "Неизвестный тип сообщения." });
            }

            Promise.resolve(handlers[message.type]()).catch(error => {
                console.error("Ошибка обработки сообщения:", error);
                send(ws, { type: "error", message: "Внутренняя ошибка сервера." });
            });
        });

        ws.on("close", () => handleDisconnect(ws));
        ws.on("error", () => {});
    });

    heartbeatTimer = setInterval(() => {
        for (const ws of wss.clients) {
            if (ws.isAlive === false) {
                ws.terminate();
                continue;
            }

            ws.isAlive = false;
            ws.ping();
        }
    }, HEARTBEAT_MS);

    wss.on("close", () => {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    });

    return wss;
}

async function shutdownGame() {
    if (loopTimer) {
        clearInterval(loopTimer);
        loopTimer = null;
    }

    if (claimCheckTimer) {
        clearInterval(claimCheckTimer);
        claimCheckTimer = null;
    }

    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }

    if (game.status === "playing") {
        game.status = "paused";
        game.pauseReason = "disconnect";
    }

    await saveState();

    if (wssInstance) {
        for (const client of wssInstance.clients) {
            client.terminate();
        }

        await new Promise(resolve => wssInstance.close(resolve));
        wssInstance = null;
    }
}

module.exports = { initGame, attachGameServer, shutdownGame };
