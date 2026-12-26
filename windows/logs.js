import fs from "node:fs";
import path from "node:path";

const MAX_SIZE = 10 * 1024 * 1024;

/**
 * Rotates every log that has grown past the limit: x.log becomes x.log.1 and so on.
 *
 * @param   {String} dir
 * @param   {Object} [opts]
 * @param   {Number} [opts.maxSize]
 * @param   {Number} [opts.keep]
 * @returns {Boolean} whether nginx has to reopen its logs
 */
const rotateLogs = (dir, { maxSize = MAX_SIZE, keep = 5 } = {}) => {
	let reopen = false;
	for (const name of fs.readdirSync(dir)) {
		const file = path.join(dir, name);
		// service.log belongs to the service, and certbot rotates its own
		if (!name.endsWith(".log") || name === "service.log" || name.startsWith("letsencrypt.")) {
			continue;
		}
		try {
			if (fs.statSync(file).size < maxSize) {
				continue;
			}
			fs.rmSync(`${file}.${keep}`, { force: true });
			for (let i = keep - 1; i > 0; i--) {
				if (fs.existsSync(`${file}.${i}`)) {
					fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
				}
			}
			if (name === "backend.log") {
				// The backend keeps this open for appending and has no way to reopen it
				fs.copyFileSync(file, `${file}.1`);
				fs.truncateSync(file);
			} else {
				fs.renameSync(file, `${file}.1`);
				reopen = true;
			}
		} catch (err) {
			console.warn(`Could not rotate ${name}: ${err.message}`);
		}
	}
	return reopen;
};

export { rotateLogs };
