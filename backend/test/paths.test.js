import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";

// NPM_ROOT is read when the module loads, so each case runs in its own process
const run = (root, expression) => {
	const code = `import * as p from "./lib/paths.js"; console.log(JSON.stringify(${expression}));`;
	const env = { ...process.env, NPM_ROOT: root };
	return JSON.parse(
		execFileSync(process.execPath, ["--input-type=module", "-e", code], {
			cwd: `${import.meta.dirname}/..`,
			env,
			stdio: ["ignore", "pipe", "ignore"],
		}),
	);
};

describe("paths", () => {
	it("changes nothing without NPM_ROOT", () => {
		assert.equal(run("", 'p.localPath("/data/keys.json")'), "/data/keys.json");
		const config = "include /data/nginx/custom/http[.]conf;";
		assert.equal(run("", `p.localiseConfig(${JSON.stringify(config)})`), config);
		assert.deepEqual(run("", "p.nginxArgs"), []);
	});

	it("puts paths under NPM_ROOT", () => {
		assert.equal(
			run("C:\\ProgramData\\Npm\\", 'p.localPath("/data/keys.json")'),
			"C:/ProgramData/Npm/data/keys.json",
		);
	});

	it("rewrites the paths in config, but not URLs or relative paths", () => {
		const config = [
			"access_log /data/logs/a.log;",
			'root "/var/www/html";',
			"include conf.d/include/proxy.conf;",
			"location ^~ /.well-known/acme-challenge/ {",
			"return 302 https://example.com/data/x;",
		].join("\n");
		assert.equal(
			run("/srv/npm", `p.localiseConfig(${JSON.stringify(config)})`),
			config.replace("/data/logs", "/srv/npm/data/logs").replace("/var/www", "/srv/npm/var/www"),
		);
	});

	it("refuses a root that would break the nginx config", () => {
		assert.throws(() => run("/srv/my npm;", "p.root"));
	});
});
