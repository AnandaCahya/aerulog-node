const axios = require("axios");
const { Axios } = require("axios");
const { EventEmitter } = require("events");
const FormData = require("form-data");
const pino = require("pino");
const fs = require("node:fs");
const path = require("node:path");

const logger = pino({ level: "error" });

class Preserver extends EventEmitter {
    constructor(configuration) {
        super();

        if (!configuration?.token || !configuration?.host) {
            throw Error("Token or host not defined");
        }

        this._token = configuration.token;
        this.host = configuration.host;

        this.clientAPI = new Axios({
            baseURL: this.host,
            headers: { Authorization: `Bot ${this._token}` },
            timeout: 10000
        });

        this.lastPing = 0;
        this.autoReportEnabled = true;
        this.failureCount = 0;
        this.failureThreshold = 3;
        this.retryDelay = 5000;

        // Auto-report interval
        setInterval(() => {
            this.trySendAutoReport().catch(err => {
                logger.error("[AutoReport] Failed:", err);
                this.emit("processError", err);
            });
        }, 10000);

        // Logger files
        this.logDir = configuration.logDir || "logs";
        this.logFile = path.join(this.logDir, "app.log");
        this.jsonFile = path.join(this.logDir, "app.jsonl");

        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }
    }

    // --------------------------
    // Auto Report System
    // --------------------------
    async trySendAutoReport() {
        try {
            const now = Date.now();
            const timeSinceLastPing = now - this.lastPing;

            if (!this.autoReportEnabled) {
                logger.warn("[AutoReport] Disabled due to repeated failures");
                return;
            }

            if (timeSinceLastPing >= 15000 || !this.lastPing) {
                await this.sendReportWithRetry();
                this.lastPing = now;
                this.failureCount = 0;
            } else {
                logger.info(`[AutoReport] Skipped: last was ${timeSinceLastPing / 1000}s ago`);
            }
        } catch (err) {
            logger.error("[trySendAutoReport] Error:", err);
            this.emit("processError", err);
        }
    }

    async sendReport() {
        try {
            const res = await this.clientAPI.post("/report");
            return res.data;
        } catch (err) {
            this.emit("error", { type: "ConnectionError", data: err });
            throw err;
        }
    }

    async sendReportWithRetry() {
        const maxAttempts = 3;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                logger.info(`[Report] Attempt ${attempt}`);
                return await this.sendReport();
            } catch (err) {
                logger.warn(`[Report] Failed attempt ${attempt}: ${err.message}`);
                this.failureCount++;

                if (this.failureCount >= this.failureThreshold) {
                    logger.error("[Report] Too many failures — auto-report disabled temporarily.");
                    this.autoReportEnabled = false;

                    setTimeout(() => {
                        this.autoReportEnabled = true;
                        this.failureCount = 0;
                        logger.warn("[Report] Auto-report re-enabled.");
                    }, 60000);

                    break;
                }

                await new Promise(resolve => setTimeout(resolve, this.retryDelay * attempt));
            }
        }

        return undefined;
    }

    // --------------------------
    // Update Profile
    // --------------------------
    async updateProfile(data) {
        try {
            const form = new FormData();

            // Append images
            await this._appendImageIfExists(form, "avatar", data?.avatar);
            await this._appendImageIfExists(form, "avatarBot", data?.avatar);
            await this._appendImageIfExists(form, "banner", data?.banner);
            await this._appendImageIfExists(form, "shardIcon", data?.shardIcon);

            this.lastPing = Date.now();

            const query = new URLSearchParams({
                ...((!isNaN(data?.shardName) || typeof data?.shardName === "string") && { shardName: `${data.shardName}` }),
                ...((!isNaN(data?.shardId) || typeof data?.shardId === "string") && { shardId: `${data.shardId}` })
            }).toString();

            const res = await this.clientAPI.post(
                `/report/update-profile?${query}`,
                form,
                { headers: form.getHeaders() }
            );

            return res.data;
        } catch (err) {
            logger.error("[updateProfile] Failed:", err);
            this.emit("error", { type: "PreserverError", data: err });
            return undefined;
        }
    }

    // Helper untuk fetch gambar
    async _appendImageIfExists(form, field, url) {
        if (!url) return;

        const buffer = await this._fetchImageAsBuffer(url);
        if (buffer) {
            form.append(field, buffer, `${field}.jpg`);
        }
    }

    async _fetchImageAsBuffer(url) {
        try {
            const response = await axios.get(url, { responseType: "arraybuffer" });
            return Buffer.from(response.data);
        } catch (err) {
            logger.warn(`[fetchImageAsBuffer] Failed to fetch ${url}: ${err.message}`);
            return null;
        }
    }

    // --------------------------
    // Local File Logging
    // --------------------------
    writeToFile(level, message, metadata) {
        const timestamp = new Date().toISOString();

        const logLine = `[${timestamp}] [${level.toUpperCase()}] ${message} ${metadata ? JSON.stringify(metadata) : ""
            }\n`;
        fs.appendFileSync(this.logFile, logLine);

        const jsonLine = JSON.stringify({ timestamp, level, message, metadata }) + "\n";
        fs.appendFileSync(this.jsonFile, jsonLine);
    }

    // --------------------------
    // Send to external server
    // --------------------------
    async sendToServer(body) {
        try {
            await this.clientAPI.post("/report/log", JSON.stringify(body), {
                headers: { 'Content-Type': 'application/json' }
            });
        } catch (err) {
            const errMsg = err?.response?.data || err.message;
            this.writeToFile("error", `Failed to send log: ${errMsg}`, body);
        }
    }

    // --------------------------
    // Logging
    // --------------------------
    async log(level, name, message, metadata = {}, source, userId) {
        const logPayload = {
            application: this.appId,
            name,
            level,
            message,
            metadata,
            source,
            userId
        };

        this.consoleOutput(level, message, metadata);
        this.writeToFile(level, message, metadata);
        await this.sendToServer(logPayload);
    }

    info(name, message, metadata = {}, source, userId) {
        return this.log("info", name, message, metadata, source, userId);
    }

    warn(name, message, metadata = {}, source, userId) {
        return this.log("warn", name, message, metadata, source, userId);
    }

    error(name, message, metadata = {}, source, userId) {
        return this.log("error", name, message, metadata, source, userId);
    }

    // --------------------------
    // Console Colored Output
    // --------------------------
    consoleOutput(level, message, metadata) {
        const colors = {
            info: "\x1b[32m",
            warn: "\x1b[33m",
            error: "\x1b[31m"
        };

        const color = colors[level] || "\x1b[0m";
        const reset = "\x1b[0m";

        console.log(`${color}[${level.toUpperCase()}] ${message}${reset}`);

        if (metadata && Object.keys(metadata).length > 0) {
            console.log("  ↳ metadata:", metadata);
        }
    }
}

module.exports = Preserver;