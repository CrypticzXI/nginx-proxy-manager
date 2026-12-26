/**
 * Lays out NPM_ROOT before nginx starts: directories, the nginx config that ships with the
 * app and the settings that only exist at runtime. This is the Windows counterpart of
 * docker/rootfs/etc/s6-overlay/s6-rc.d/prepare.
 */
import { Resolver } from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { localiseConfig } from "../backend/lib/paths.js";

const DIRECTORIES = [
	"data/access",
	"data/custom_ssl",
	"data/letsencrypt-acme-challenge",
	"data/logs",
	"data/nginx/custom",
	"data/nginx/dead_host",
	"data/nginx/default_host",
	"data/nginx/default_www",
	"data/nginx/proxy_host",
	"data/nginx/redirection_host",
	"data/nginx/stream",
	"data/nginx/temp",
	"etc/letsencrypt",
	"etc/nginx/conf.d/include",
	"etc/nginx/logs",
	"etc/nginx/temp",
	"public",
	"python",
	"run/nginx",
	"tmp/nginx/body",
	"var/lib/nginx/cache/private",
	"var/lib/nginx/cache/public",
	"var/www/html",
];

const isTrue = (value) => /^(1|true|yes|on)$/i.test((value || "").trim());

const portNumber = (value, fallback) => {
	const port = Number(value || fallback);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
};

/**
 * Same as prepare/50-ipv6.sh
 *
 * @param   {String}  text
 * @param   {Boolean} disabled
 * @returns {String}
 */
const applyIpv6 = (text, disabled) =>
	disabled
		? text.replace(/^([^#\n]*)listen \[::/gm, "$1#listen [::")
		: text.replace(/^(\s*)#listen \[::\]/gm, "$1listen [::]");

/**
 * nginx.conf without the parts that only make sense in the container
 *
 * @param   {String} text
 * @returns {String}
 */
const nginxConf = (text) =>
	localiseConfig(
		text
			.replace(/^user npm;\n/m, "")
			.replace(/^include \/etc\/nginx\/modules\/\*\.conf;\n/m, "")
			// Not supported by nginx for Windows
			.replace(/^pcre_jit on;\n/m, "")
			// Only one worker accepts connections on Windows
			.replace(/^worker_processes auto;/m, "worker_processes 1;"),
	);

/**
 * @param   {String} text  production.conf.template
 * @param   {Object} opts
 * @param   {String} opts.adminListen
 * @param   {Number} opts.adminPort
 * @param   {Number} opts.backendPort
 * @param   {String} opts.frontendDir
 * @param   {String} opts.peerSecret
 * @returns {String}
 */
const adminConf = (text, opts) => {
	let v4 = opts.adminListen;
	let v6 = null;
	if (v4 === "127.0.0.1") {
		// Browsers may resolve localhost to either
		v6 = "[::1]";
	} else if (v4 === "0.0.0.0") {
		v6 = "[::]";
	} else if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(v4)) {
		console.warn(`NPM_ADMIN_LISTEN is not an IPv4 address, using 127.0.0.1: ${v4}`);
		v4 = "127.0.0.1";
		v6 = "[::1]";
	}

	return text
		.replace("listen {{NPM_ADMIN_PORT}} default;", `listen ${v4}:${opts.adminPort} default;`)
		.replace(
			"listen [::]:{{NPM_ADMIN_PORT}} default;",
			v6 ? `listen ${v6}:${opts.adminPort} default;` : "# IPv6 is not used with this NPM_ADMIN_LISTEN",
		)
		.replace("root /app/frontend;", () => `root "${opts.frontendDir.replace(/\\/g, "/")}";`)
		.replace("access_log /dev/null;", "access_log off;")
		.replace("{{NPM_PEER_SECRET}}", opts.peerSecret)
		.replace("http://127.0.0.1:3000/", `http://127.0.0.1:${opts.backendPort}/`);
};

/**
 * @param   {String[]} servers  as given by dns.getServers()
 * @param   {Boolean}  ipv6Disabled
 * @returns {String}
 */
const resolversConf = (servers, ipv6Disabled) => {
	const usable = servers
		// Scoped addresses are useless without their scope, and fec0: is a placeholder that
		// Windows lists for adapters that have no IPv6 DNS server
		.filter((server) => !/^\[?(fe80|fec0):/i.test(server) && !server.includes("%"))
		.map((server) =>
			server.includes(":") && !server.startsWith("[") && !server.includes(".") ? `[${server}]` : server,
		);
	if (!usable.length) {
		return "";
	}
	return `resolver ${[...new Set(usable)].join(" ")}${ipv6Disabled ? " ipv6=off" : ""} valid=10s;\n`;
};

/**
 * Writes the resolvers nginx uses for upstream host names.
 *
 * @param   {String}  root
 * @param   {Object}  env
 * @returns {Boolean} whether the file changed
 */
const writeResolvers = (root, env) => {
	if (isTrue(env.DISABLE_RESOLVER)) {
		return false;
	}
	const filename = path.join(root, "etc/nginx/conf.d/include/resolvers.conf");
	// A new Resolver reads the current system configuration; the module level one does not
	const content = resolversConf(new Resolver().getServers(), isTrue(env.DISABLE_IPV6));
	const current = fs.existsSync(filename) ? fs.readFileSync(filename, "utf8") : "";
	// Keep the last known servers while the network is down
	if (!content || content === current) {
		return false;
	}
	fs.writeFileSync(filename, content);
	return true;
};

/**
 * @param   {Object} opts
 * @param   {String} opts.root         NPM_ROOT
 * @param   {String} opts.rootfs       docker/rootfs as shipped with the app
 * @param   {String} opts.frontendDir
 * @param   {String} opts.peerSecret
 * @param   {Number} opts.backendPort
 * @param   {Object} opts.env
 * @returns {{adminPort: Number}}
 */
const prepare = ({ root, rootfs, frontendDir, peerSecret, backendPort, env }) => {
	for (const dir of DIRECTORIES) {
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	}

	const ipv6Disabled = isTrue(env.DISABLE_IPV6);
	const adminPort = portNumber(env.NPM_ADMIN_PORT, 81);
	const read = (name) => fs.readFileSync(path.join(rootfs, name), "utf8").replace(/\r\n/g, "\n");
	const write = (name, content) => fs.writeFileSync(path.join(root, name), content);

	write("etc/nginx/nginx.conf", nginxConf(read("etc/nginx/nginx.conf")));
	write("etc/nginx/mime.types", read("etc/nginx/mime.types"));
	write("etc/letsencrypt.ini", localiseConfig(`config-dir = /etc/letsencrypt\n${read("etc/letsencrypt.ini")}`));
	write("var/www/html/index.html", read("var/www/html/index.html"));
	write(
		"etc/nginx/conf.d/default.conf",
		applyIpv6(
			localiseConfig(
				read("etc/nginx/conf.d/default.conf").replace(
					"error_log /dev/null crit;",
					"error_log /data/logs/fallback_http_error.log crit;",
				),
			),
			ipv6Disabled,
		),
	);
	write(
		"etc/nginx/conf.d/production.conf",
		applyIpv6(
			adminConf(read("etc/nginx/conf.d/production.conf.template"), {
				adminListen: (env.NPM_ADMIN_LISTEN || "127.0.0.1").trim(),
				adminPort,
				backendPort,
				frontendDir,
				peerSecret,
			}),
			ipv6Disabled,
		),
	);

	for (const name of fs.readdirSync(path.join(rootfs, "etc/nginx/conf.d/include"))) {
		// The backend fills ip_ranges.conf in; don't lose that when it can't be fetched again
		const keep = name === "ip_ranges.conf" && fs.existsSync(path.join(root, "etc/nginx/conf.d/include", name));
		if (name.endsWith(".conf") && !keep) {
			write(`etc/nginx/conf.d/include/${name}`, localiseConfig(read(`etc/nginx/conf.d/include/${name}`)));
		}
	}

	// Hosts that were generated before DISABLE_IPV6 was changed
	for (const dir of ["dead_host", "default_host", "proxy_host", "redirection_host", "stream", "temp"]) {
		for (const name of fs.readdirSync(path.join(root, "data/nginx", dir))) {
			if (name.endsWith(".conf")) {
				const file = `data/nginx/${dir}/${name}`;
				const before = fs.readFileSync(path.join(root, file), "utf8");
				const after = applyIpv6(before, ipv6Disabled);
				if (after !== before) {
					write(file, after);
				}
			}
		}
	}

	writeResolvers(root, env);

	// Nothing is running yet, so this can only be left over from a crash
	fs.rmSync(path.join(root, "run/nginx/nginx.pid"), { force: true });

	// The tray icon runs as the signed in user, who can read this directory only
	write("public/admin-port.txt", `${adminPort}\n`);

	return { adminPort };
};

export { adminConf, applyIpv6, nginxConf, portNumber, prepare, resolversConf, writeResolvers };
