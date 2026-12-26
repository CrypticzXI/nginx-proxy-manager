/**
 * Runs nginx and the backend, and restarts them when they exit. Started by npm-service.exe,
 * which asks for a stop by closing stdin.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { nginxArgs, nginxCommand, root } from "../backend/lib/paths.js";
import { rotateLogs } from "./logs.js";
import { portNumber, prepare, writeResolvers } from "./prepare.js";

const app = path.resolve(import.meta.dirname, "..");
const RESTART_MIN_MS = 1000;
const RESTART_MAX_MS = 60 * 1000;

if (!root) {
	console.error("NPM_ROOT is not set");
	process.exit(1);
}

let stopping = false;
const children = {};

const log = (message) => console.log(`${new Date().toISOString()} [Service] ${message}`);

const keepRunning = (name, command, args, options) => {
	let delay = RESTART_MIN_MS;

	const start = () => {
		if (stopping) {
			return;
		}
		const startedAt = Date.now();
		log(`Starting ${name}`);
		const child = spawn(command, args, { ...options, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
		children[name] = child;

		let ended = false;
		const onEnd = (reason) => {
			if (ended) {
				return;
			}
			ended = true;
			delete children[name];
			if (stopping) {
				return;
			}
			delay = Date.now() - startedAt > RESTART_MAX_MS ? RESTART_MIN_MS : Math.min(delay * 2, RESTART_MAX_MS);
			log(`${name} stopped (${reason}), starting it again in ${delay / 1000}s`);
			setTimeout(start, delay);
		};
		child.on("error", (err) => onEnd(err.message));
		child.on("exit", (code, signal) => onEnd(signal || `exit code ${code}`));
	};

	start();
};

const signalNginx = (signal) =>
	new Promise((resolve) => {
		if (!children.nginx) {
			resolve();
			return;
		}
		execFile(nginxCommand, [...nginxArgs, "-s", signal], { windowsHide: true }, (err, _stdout, stderr) => {
			if (err) {
				log(`nginx -s ${signal} failed: ${stderr || err.message}`);
			}
			resolve();
		});
	});

const stop = async () => {
	if (stopping) {
		return;
	}
	stopping = true;
	log("Stopping");
	children.backend?.kill();
	await signalNginx("stop");
	const deadline = Date.now() + 5000;
	while (children.nginx && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	children.nginx?.kill();
	process.exit(0);
};

const canListenOnIpv6 = () =>
	new Promise((resolve) => {
		const server = createServer();
		server.on("error", () => resolve(false));
		server.listen(0, "::", () => server.close(() => resolve(true)));
	});

// nginx doesn't start at all when it can't open one of its listeners
if (process.env.DISABLE_IPV6 === undefined && !(await canListenOnIpv6())) {
	log("IPv6 is not available on this computer, continuing without it");
	process.env.DISABLE_IPV6 = "true";
}

const peerSecret = randomBytes(32).toString("hex");
const backendPort = portNumber(process.env.BACKEND_PORT, 38181);

const { adminPort } = prepare({
	root,
	rootfs: path.join(app, "rootfs"),
	frontendDir: path.join(app, "frontend"),
	peerSecret,
	backendPort,
	env: process.env,
});
log(`Admin interface: http://localhost:${adminPort}`);

const backendDir = path.join(app, "backend");
keepRunning("nginx", nginxCommand, nginxArgs, { cwd: path.join(root, "etc/nginx") });
keepRunning("backend", process.execPath, ["--max_old_space_size=250", "index.js"], {
	cwd: backendDir,
	env: {
		...process.env,
		BACKEND_HOST: "127.0.0.1",
		BACKEND_PORT: `${backendPort}`,
		NODE_CONFIG_DIR: path.join(root, "config"),
		NODE_ENV: "production",
		NODE_OPTIONS: "--openssl-legacy-provider",
		NPM_PEER_SECRET: peerSecret,
	},
});

const rotate = async () => {
	if (rotateLogs(path.join(root, "data/logs"))) {
		await signalNginx("reopen");
	}
};
setInterval(rotate, 60 * 60 * 1000);

// The service can start before the network is up, and laptops move between networks
setInterval(async () => {
	if (writeResolvers(root, process.env)) {
		log("DNS servers changed, reloading nginx");
		await signalNginx("reload");
	}
}, 30 * 1000);

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.stdin.resume();
