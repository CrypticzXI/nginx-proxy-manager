/**
 * The app addresses its files by the absolute paths they have in the Docker image
 * (/data, /etc/letsencrypt, /etc/nginx, ...). Outside of Docker, NPM_ROOT holds the
 * directory that those paths live under. Without NPM_ROOT everything here is a no-op.
 */
const isWindows = process.platform === "win32";

// nginx reads a backslash in its config as an escape, and Windows accepts forward slashes
const root = (process.env.NPM_ROOT || "").replace(/\\/g, "/").replace(/\/+$/, "");

// The value is written unquoted into nginx and certbot config
if (root && !/^([a-z]:)?(\/[\w.-]+)+$/i.test(root)) {
	throw new Error(`NPM_ROOT must be an absolute path without spaces or special characters: ${root}`);
}

/**
 * @param   {String} path  absolute path in the Docker image
 * @returns {String}
 */
const localPath = (path) => `${root}${path}`;

/**
 * Rewrites the absolute paths in nginx/certbot config that ships with the app.
 * Never pass user supplied config through this.
 *
 * @param   {String} text
 * @returns {String}
 */
const localiseConfig = (text) => {
	let out = text;
	if (root) {
		out = out.replace(
			/(^|[\s"])(\/(?:app|data|etc|run|tmp|var)\/)/gm,
			(_, before, dir) => `${before}${root}${dir}`,
		);
	}
	if (isWindows) {
		// Optional includes are written as "name[.]conf", because a glob may match nothing.
		// nginx for Windows only knows the * and ? wildcards.
		out = out.replace(/\[\.\]conf;/g, ".con?;");
		// It has no SO_REUSEPORT either, and logs an error for each use
		out = out.replace(/ reuseport\b/g, "");
	}
	return out;
};

const nginxCommand = isWindows ? "nginx" : "/usr/sbin/nginx";
const nginxArgs = root ? ["-p", `${root}/etc/nginx/`, "-c", `${root}/etc/nginx/nginx.conf`] : [];

// certbot has no .exe on Windows; the service points NPM_CERTBOT at a script that starts it
const certbotCommand = isWindows ? "python" : "certbot";
const certbotArgs = isWindows ? [process.env.NPM_CERTBOT || "run-certbot.py"] : [];

export { certbotArgs, certbotCommand, isWindows, localiseConfig, localPath, nginxArgs, nginxCommand, root };
