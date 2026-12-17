const STORAGE_KEY = "pong-online-identity";
const CACHE_KEY = "pong-online-cache";
const RECONNECT_MAX_DELAY = 10000;
const PADDLE_SEND_INTERVAL = 25;
const KEYBOARD_PADDLE_SPEED = 620;

const DEFAULT_FIELD = { width: 800, height: 500 };
const DEFAULT_GEOMETRY = {
    paddleWidth: 12,
    paddleHeight: 90,
    paddleOffset: 24,
    ballRadius: 9
};

const state = {
    socket: null,
    connected: false,
    joined: false,
    replaced: false,
    autoJoin: true,
    myId: null,
    seat: null,
    players: { left: null, right: null, spectators: 0, canClaimSeat: false },
    snapshot: null,
    lastBallSeq: null,
    field: { ...DEFAULT_FIELD },
    geometry: { ...DEFAULT_GEOMETRY },
    reconnectAttempt: 0,
    reconnectTimer: null,
    pendingName: "",
    localTargetY: DEFAULT_FIELD.height / 2,
    lastPaddleSent: 0
};

const keys = {
    up: false,
    down: false
};

const view = {
    ball: { x: DEFAULT_FIELD.width / 2, y: DEFAULT_FIELD.height / 2 },
    left: DEFAULT_FIELD.height / 2,
    right: DEFAULT_FIELD.height / 2
};

const elements = {
    connectionDot: document.getElementById("connection-dot"),
    connectionText: document.getElementById("connection-text"),
    joinPanel: document.getElementById("join-panel"),
    joinForm: document.getElementById("join-form"),
    nameInput: document.getElementById("name-input"),
    joinError: document.getElementById("join-error"),
    game: document.getElementById("game"),
    board: document.getElementById("board"),
    overlay: document.getElementById("overlay"),
    leftName: document.getElementById("left-name"),
    leftScore: document.getElementById("left-score"),
    rightName: document.getElementById("right-name"),
    rightScore: document.getElementById("right-score"),
    gameStatus: document.getElementById("game-status"),
    winScore: document.getElementById("win-score"),
    stateVersion: document.getElementById("state-version"),
    seatInfo: document.getElementById("seat-info"),
    pauseButton: document.getElementById("pause-button"),
    restartButton: document.getElementById("restart-button"),
    claimSeatButton: document.getElementById("claim-seat-button"),
    copyLinkButton: document.getElementById("copy-link-button"),
    leaveButton: document.getElementById("leave-button"),
    speedMode: document.getElementById("speed-mode"),
    winScoreSelect: document.getElementById("win-score-select"),
    spectators: document.getElementById("spectators"),
    toasts: document.getElementById("toasts")
};

const context = elements.board.getContext("2d");

let identity = loadIdentity();
let lastFrameTime = performance.now();

function loadIdentity() {
    try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");

        return {
            playerId: Number(parsed.playerId) || null,
            token: typeof parsed.token === "string" ? parsed.token : null,
            name: typeof parsed.name === "string" ? parsed.name : "",
            active: Boolean(parsed.active)
        };
    } catch {
        return { playerId: null, token: null, name: "", active: false };
    }
}

function saveIdentity() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(identity));
}

function saveCache() {
    if (!state.snapshot) {
        return;
    }

    try {
        localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({
                snapshot: state.snapshot,
                players: state.players
            })
        );
    } catch {
    }
}

function loadCache() {
    try {
        const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");

        if (parsed && parsed.snapshot && parsed.players) {
            return parsed;
        }
    } catch {
    }

    return null;
}

function clearCache() {
    localStorage.removeItem(CACHE_KEY);
}

function setStatus(mode, text) {
    elements.connectionDot.className = `dot dot-${mode}`;
    elements.connectionText.textContent = text;
}

function showToast(message, type = "error") {
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;

    elements.toasts.appendChild(toast);

    setTimeout(() => {
        toast.remove();
    }, 4500);
}

function updateCursorState() {
    const activePlayer =
        state.connected &&
        state.joined &&
        Boolean(state.seat) &&
        Boolean(state.snapshot && state.snapshot.status === "playing");

    elements.board.classList.toggle("playing-cursor", activePlayer);
}

function connect() {
    if (state.replaced) {
        return;
    }

    if (
        state.socket &&
        (state.socket.readyState === WebSocket.OPEN ||
            state.socket.readyState === WebSocket.CONNECTING)
    ) {
        return;
    }

    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}`);

    state.socket = socket;
    setStatus("connecting", "Подключение...");

    socket.addEventListener("open", () => {
        state.connected = true;
        state.reconnectAttempt = 0;

        if (state.reconnectTimer) {
            clearTimeout(state.reconnectTimer);
            state.reconnectTimer = null;
        }

        setStatus("online", "Подключено");

        const name = state.pendingName || (state.autoJoin && identity.active ? identity.name : "");

        if (name) {
            sendJoin(name);
        }
    });

    socket.addEventListener("message", event => {
        let message = null;

        try {
            message = JSON.parse(event.data);
        } catch {
            return;
        }

        handleMessage(message);
    });

    socket.addEventListener("close", event => {
        state.connected = false;
        state.joined = false;
        keys.up = false;
        keys.down = false;
        updateCursorState();

        if (event.code === 4000 || state.replaced) {
            state.replaced = true;
            setStatus("offline", "Сессия открыта в другой вкладке");
            elements.overlay.textContent =
                "Сессия перенесена в другую вкладку. Обновите страницу, чтобы вернуться сюда.";
            elements.overlay.classList.remove("hidden");
            return;
        }

        if (!elements.game.classList.contains("hidden")) {
            elements.overlay.textContent = "Нет соединения · Переподключение…";
            elements.overlay.classList.remove("hidden");
        }

        scheduleReconnect();
    });

    socket.addEventListener("error", () => {
        socket.close();
    });
}

function scheduleReconnect() {
    if (state.reconnectTimer || state.replaced) {
        return;
    }

    state.reconnectAttempt += 1;

    const delay = Math.min(
        1000 * Math.pow(2, state.reconnectAttempt - 1),
        RECONNECT_MAX_DELAY
    );

    setStatus(
        "offline",
        `Нет соединения. Повтор через ${Math.round(delay / 1000)} с...`
    );

    state.reconnectTimer = setTimeout(() => {
        state.reconnectTimer = null;
        connect();
    }, delay);
}

function sendJson(payload) {
    if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
        return false;
    }

    state.socket.send(JSON.stringify(payload));
    return true;
}

function sendJoin(name) {
    sendJson({
        type: "join",
        name,
        playerId: identity.playerId,
        token: identity.token
    });
}

function handleMessage(message) {
    switch (message.type) {
        case "joined":
            return handleJoined(message);
        case "state":
            return applyState(message.state);
        case "players":
            return updatePlayers(message.players);
        case "conflict":
            if (message.players) {
                updatePlayers(message.players);
            }
            if (message.state) {
                applyState(message.state, true);
            }
            return showToast(message.message, "warning");
        case "replaced":
            state.replaced = true;
            return showToast(message.message, "warning");
        case "left":
            return handleLeft();
        case "error":
            if (!state.joined) {
                elements.joinError.textContent = message.message;
                elements.joinError.classList.remove("hidden");
            }
            return showToast(message.message, "error");
        default:
            return;
    }
}

function handleJoined(message) {
    state.joined = true;
    state.autoJoin = true;
    state.myId = message.you;
    state.seat = message.seat;
    state.geometry = message.geometry;
    state.field = message.state.field;
    state.players = message.players;
    state.pendingName = "";

    if (message.you) {
        identity.playerId = message.you;
        if (message.token) {
            identity.token = message.token;
        }
    } else {
        identity.playerId = null;
        identity.token = null;
    }

    identity.name = message.name || identity.name;
    identity.active = true;
    saveIdentity();

    elements.board.width = state.field.width;
    elements.board.height = state.field.height;

    elements.joinPanel.classList.add("hidden");
    elements.game.classList.remove("hidden");

    elements.seatInfo.textContent = state.seat
        ? `Вы играете ${state.seat === "left" ? "слева (голубая ракетка)" : "справа (оранжевая ракетка)"}`
        : "Вы наблюдаете за игрой";

    const isPlayer = Boolean(state.seat);
    elements.speedMode.disabled = !isPlayer;
    elements.winScoreSelect.disabled = !isPlayer;

    state.localTargetY = state.seat
        ? message.state.paddles[state.seat]
        : state.field.height / 2;

    applyState(message.state, true);
    updatePlayers(message.players);

    if (message.seatConflict) {
        showToast(
            state.seat
                ? "Первое место заняли одновременно — вам назначена свободная сторона."
                : "Оба места заняли одновременно — вы подключены как зритель.",
            "warning"
        );
    } else {
        showToast("Вы в игре.", "success");
    }
}

function handleLeft() {
    state.joined = false;
    state.autoJoin = false;
    state.myId = null;
    state.seat = null;
    state.pendingName = "";
    keys.up = false;
    keys.down = false;

    identity.playerId = null;
    identity.token = null;
    identity.active = false;
    saveIdentity();
    clearCache();

    elements.nameInput.value = identity.name;
    elements.game.classList.add("hidden");
    elements.joinPanel.classList.remove("hidden");
    updateCursorState();
    showToast("Вы вышли из матча.", "success");
}

function applyState(snapshot, immediate = false) {
    const ballTeleported =
        state.lastBallSeq !== null &&
        snapshot.ball.seq !== undefined &&
        snapshot.ball.seq !== state.lastBallSeq;

    const jumpDistance = Math.hypot(
        snapshot.ball.x - view.ball.x,
        snapshot.ball.y - view.ball.y
    );

    state.snapshot = snapshot;
    state.lastBallSeq = snapshot.ball.seq ?? state.lastBallSeq;

    if (immediate || ballTeleported || jumpDistance > 180) {
        view.ball.x = snapshot.ball.x;
        view.ball.y = snapshot.ball.y;
    }

    if (immediate) {
        view.left = snapshot.paddles.left;
        view.right = snapshot.paddles.right;
    }

    elements.leftScore.textContent = String(snapshot.scores.left);
    elements.rightScore.textContent = String(snapshot.scores.right);
    elements.winScore.textContent = String(snapshot.winScore);
    elements.stateVersion.textContent = `v${snapshot.version}`;

    if (elements.speedMode.value !== snapshot.speedMode) {
        elements.speedMode.value = snapshot.speedMode;
    }

    if (elements.winScoreSelect.value !== String(snapshot.winScore)) {
        elements.winScoreSelect.value = String(snapshot.winScore);
    }

    const winnerName =
        snapshot.winner === "left"
            ? (state.players.left ? state.players.left.name : "левая ракетка")
            : (state.players.right ? state.players.right.name : "правая ракетка");

    let statusText = "";

    if (snapshot.status === "waiting") {
        statusText = "Ожидание второго игрока…";
    } else if (snapshot.status === "playing") {
        statusText = snapshot.serving ? "Подача…" : "Игра идёт";
    } else if (snapshot.status === "paused") {
        statusText =
            snapshot.pauseReason === "manual"
                ? "Пауза (поставлена игроком)"
                : "Пауза — соперник отключился";
    } else if (snapshot.status === "finished") {
        statusText = `Победил ${winnerName}! (${snapshot.scores.left}:${snapshot.scores.right})`;
    }

    elements.gameStatus.textContent = statusText;

    const showOverlay =
        !state.connected ||
        snapshot.status === "waiting" ||
        snapshot.status === "paused" ||
        snapshot.status === "finished";

    elements.overlay.textContent = state.connected
        ? statusText
        : "Нет соединения · Переподключение…";
    elements.overlay.classList.toggle("hidden", !showOverlay);

    const isPlayer = Boolean(state.seat);
    const canTogglePause =
        isPlayer &&
        (snapshot.status === "playing" ||
            (snapshot.status === "paused" && snapshot.pauseReason === "manual"));

    elements.pauseButton.classList.toggle("hidden", !canTogglePause);
    elements.pauseButton.textContent =
        snapshot.status === "paused" ? "Продолжить" : "Пауза";

    const showRestart = isPlayer && snapshot.status !== "waiting";
    elements.restartButton.classList.toggle("hidden", !showRestart);
    elements.restartButton.textContent =
        snapshot.status === "finished" ? "Реванш" : "Новая партия";

    updateCursorState();
    saveCache();
}

function updatePlayers(players) {
    state.players = players;

    const setTeam = (element, player) => {
        element.textContent = player ? player.name : "Свободно";
        element.classList.toggle("offline", Boolean(player && !player.connected));
    };

    setTeam(elements.leftName, players.left);
    setTeam(elements.rightName, players.right);

    elements.spectators.textContent =
        players.spectators > 0 ? `Зрителей: ${players.spectators}` : "";

    const showClaim =
        state.joined && !state.seat && Boolean(players.canClaimSeat);
    elements.claimSeatButton.classList.toggle("hidden", !showClaim);

    saveCache();
}

function sendPaddle(y, force = false) {
    if (!state.seat || !state.connected) {
        return;
    }

    const half = state.geometry.paddleHeight / 2;
    const clamped = Math.max(half, Math.min(state.field.height - half, y));
    const now = performance.now();

    if (!force && now - state.lastPaddleSent < PADDLE_SEND_INTERVAL) {
        return;
    }

    state.lastPaddleSent = now;
    sendJson({ type: "paddle", y: clamped });
}

function eventToFieldY(event) {
    const rect = elements.board.getBoundingClientRect();
    const clientY = event.touches ? event.touches[0].clientY : event.clientY;

    return ((clientY - rect.top) / rect.height) * state.field.height;
}

elements.board.addEventListener("mousemove", event => {
    if (!state.joined || !state.connected || !state.seat) {
        return;
    }

    state.localTargetY = eventToFieldY(event);
    sendPaddle(state.localTargetY);
});

elements.board.addEventListener(
    "touchmove",
    event => {
        if (!state.joined || !state.connected || !state.seat) {
            return;
        }

        event.preventDefault();
        state.localTargetY = eventToFieldY(event);
        sendPaddle(state.localTargetY);
    },
    { passive: false }
);

function isFormElement(target) {
    if (!target) {
        return false;
    }

    const tag = target.tagName;
    return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
}

document.addEventListener("keydown", event => {
    if (!state.joined || !state.connected || !state.seat || isFormElement(event.target)) {
        return;
    }

    if (event.key === "ArrowUp" || event.key === "w" || event.key === "W" || event.key === "ц" || event.key === "Ц") {
        event.preventDefault();
        keys.up = true;
    } else if (event.key === "ArrowDown" || event.key === "s" || event.key === "S" || event.key === "ы" || event.key === "Ы") {
        event.preventDefault();
        keys.down = true;
    }
});

document.addEventListener("keyup", event => {
    if (event.key === "ArrowUp" || event.key === "w" || event.key === "W" || event.key === "ц" || event.key === "Ц") {
        keys.up = false;
    } else if (event.key === "ArrowDown" || event.key === "s" || event.key === "S" || event.key === "ы" || event.key === "Ы") {
        keys.down = false;
    }
});

window.addEventListener("blur", () => {
    keys.up = false;
    keys.down = false;
});

elements.joinForm.addEventListener("submit", event => {
    event.preventDefault();

    const name = elements.nameInput.value.trim();

    if (!name) {
        elements.joinError.textContent = "Введите имя игрока.";
        elements.joinError.classList.remove("hidden");
        return;
    }

    elements.joinError.classList.add("hidden");
    state.pendingName = name;
    state.autoJoin = true;
    state.replaced = false;
    identity.name = name;
    identity.active = true;
    saveIdentity();

    if (state.socket && state.socket.readyState === WebSocket.OPEN) {
        sendJoin(name);
    } else {
        connect();
    }
});

elements.pauseButton.addEventListener("click", () => {
    if (!state.snapshot) {
        return;
    }

    sendJson({
        type: "toggle_pause",
        expectedVersion: state.snapshot.version
    });
});

elements.restartButton.addEventListener("click", () => {
    if (!state.snapshot) {
        return;
    }

    if (
        state.snapshot.status !== "finished" &&
        !window.confirm("Начать новую партию? Счёт будет сброшен.")
    ) {
        return;
    }

    sendJson({
        type: "restart",
        expectedVersion: state.snapshot.version
    });
});

elements.claimSeatButton.addEventListener("click", () => {
    if (!state.snapshot) {
        return;
    }

    sendJson({
        type: "claim_seat",
        expectedVersion: state.snapshot.version
    });
});

elements.speedMode.addEventListener("change", () => {
    if (!state.snapshot || !state.seat) {
        return;
    }

    sendJson({
        type: "update_settings",
        expectedVersion: state.snapshot.version,
        speedMode: elements.speedMode.value
    });
});

elements.winScoreSelect.addEventListener("change", () => {
    if (!state.snapshot || !state.seat) {
        return;
    }

    sendJson({
        type: "update_settings",
        expectedVersion: state.snapshot.version,
        winScore: Number(elements.winScoreSelect.value)
    });
});

elements.copyLinkButton.addEventListener("click", async () => {
    try {
        await navigator.clipboard.writeText(window.location.href);
        showToast("Ссылка на игру скопирована.", "success");
    } catch {
        showToast(`Скопируйте адрес вручную: ${window.location.href}`, "warning");
    }
});

elements.leaveButton.addEventListener("click", () => {
    if (!sendJson({ type: "leave" })) {
        handleLeft();
    }
});

function draw() {
    const field = state.field;
    const geometry = state.geometry;

    context.fillStyle = "#0b1220";
    context.fillRect(0, 0, field.width, field.height);

    context.strokeStyle = "rgba(148, 163, 184, 0.25)";
    context.lineWidth = 2;
    context.setLineDash([12, 16]);
    context.beginPath();
    context.moveTo(field.width / 2, 0);
    context.lineTo(field.width / 2, field.height);
    context.stroke();
    context.setLineDash([]);

    const leftColor =
        (state.players.left && state.players.left.color) || "#38bdf8";
    const rightColor =
        (state.players.right && state.players.right.color) || "#f97316";

    context.fillStyle = leftColor;
    context.fillRect(
        geometry.paddleOffset,
        view.left - geometry.paddleHeight / 2,
        geometry.paddleWidth,
        geometry.paddleHeight
    );

    context.fillStyle = rightColor;
    context.fillRect(
        field.width - geometry.paddleOffset - geometry.paddleWidth,
        view.right - geometry.paddleHeight / 2,
        geometry.paddleWidth,
        geometry.paddleHeight
    );

    context.beginPath();
    context.arc(
        view.ball.x,
        view.ball.y,
        geometry.ballRadius,
        0,
        Math.PI * 2
    );
    context.fillStyle =
        state.snapshot && state.snapshot.serving ? "#fde047" : "#f8fafc";
    context.shadowColor = "rgba(248, 250, 252, 0.8)";
    context.shadowBlur = 16;
    context.fill();
    context.shadowBlur = 0;
}

function frame(now) {
    const dt = Math.min((now - lastFrameTime) / 1000, 0.05);
    lastFrameTime = now;

    if (state.joined && state.connected && state.seat && (keys.up || keys.down)) {
        const direction = (keys.down ? 1 : 0) - (keys.up ? 1 : 0);

        if (direction !== 0) {
            const half = state.geometry.paddleHeight / 2;
            state.localTargetY = Math.max(
                half,
                Math.min(
                    state.field.height - half,
                    state.localTargetY + direction * KEYBOARD_PADDLE_SPEED * dt
                )
            );
            sendPaddle(state.localTargetY);
        }
    }

    const snapshot = state.snapshot;

    if (snapshot) {
        const ballAlpha = 1 - Math.exp(-18 * dt);
        const paddleAlpha = 1 - Math.exp(-24 * dt);

        view.ball.x += (snapshot.ball.x - view.ball.x) * ballAlpha;
        view.ball.y += (snapshot.ball.y - view.ball.y) * ballAlpha;
        view.left += (snapshot.paddles.left - view.left) * paddleAlpha;
        view.right += (snapshot.paddles.right - view.right) * paddleAlpha;
        draw();
    }

    requestAnimationFrame(frame);
}

if (identity.name) {
    elements.nameInput.value = identity.name;

    if (identity.active) {
        const cached = loadCache();
        if (cached) {
            elements.joinPanel.classList.add("hidden");
            elements.game.classList.remove("hidden");
            updatePlayers(cached.players);
            applyState(cached.snapshot, true);
        }
    }
}

requestAnimationFrame(frame);
connect();
