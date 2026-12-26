import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { rotateLogs } from "../logs.js";
import { adminConf, applyIpv6, nginxConf, portNumber, prepare, resolversConf } from "../prepare.js";

const rootfs = path.join(import.meta.dirname, "../../docker/rootfs");
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "npm-test-"));
const template = fs.readFileSync(path.join(rootfs, "etc/nginx/conf.d/production.conf.template"), "utf8");
const admin = (adminListen) =>
	adminConf(template, {
		adminListen,
		adminPort: 8181,
		backendPort: 38181,
		frontendDir: "C:\\Program Files\\Npm\\frontend",
		peerSecret: "s3cret",
	});

describe("adminConf", () => {
	it("fills in the whole template", () => {
		const conf = admin("127.0.0.1");
		assert.doesNotMatch(conf, /\{\{|\/dev\/null|\/app\/frontend|:3000/);
		assert.match(conf, /root "C:\/Program Files\/Npm\/frontend";/);
		assert.match(conf, /http:\/\/127\.0\.0\.1:38181\//);
		assert.match(conf, /"s3cret"/);
	});

	it("only listens on this computer unless told otherwise", () => {
		assert.match(admin("127.0.0.1"), /listen 127\.0\.0\.1:8181 default;\n\s*listen \[::1\]:8181 default;/);
		assert.match(admin("0.0.0.0"), /listen 0\.0\.0\.0:8181 default;\n\s*listen \[::\]:8181 default;/);
		assert.match(admin("0.0.0.0; evil"), /listen 127\.0\.0\.1:8181 default;/);
	});
});

describe("nginxConf", () => {
	it("drops what nginx for Windows can't do", () => {
		const conf = nginxConf(fs.readFileSync(path.join(rootfs, "etc/nginx/nginx.conf"), "utf8"));
		assert.doesNotMatch(conf, /^user |^pcre_jit|modules\/\*|worker_processes auto/m);
	});
});

describe("applyIpv6", () => {
	it("turns the listeners off and on again", () => {
		const conf = "\tlisten 80;\n\tlisten [::]:80;\n";
		const off = applyIpv6(conf, true);
		assert.equal(off, "\tlisten 80;\n\t#listen [::]:80;\n");
		assert.equal(applyIpv6(off, true), off);
		assert.equal(applyIpv6(off, false), conf);
	});
});

describe("resolversConf", () => {
	it("skips addresses nginx can't use", () => {
		assert.equal(
			resolversConf(["192.168.1.1", "2001:db8::1", "fe80::1%4", "fec0:0:0:ffff::1", "192.168.1.1"], false),
			"resolver 192.168.1.1 [2001:db8::1] valid=10s;\n",
		);
		assert.equal(resolversConf(["10.0.0.1:5353"], true), "resolver 10.0.0.1:5353 ipv6=off valid=10s;\n");
		assert.equal(resolversConf(["fec0:0:0:ffff::1"], false), "");
	});
});

describe("portNumber", () => {
	it("falls back when it isn't a port", () => {
		assert.equal(portNumber("8181", 81), 8181);
		assert.equal(portNumber("81; evil", 81), 81);
		assert.equal(portNumber("70000", 81), 81);
		assert.equal(portNumber(undefined, 81), 81);
	});
});

describe("prepare", () => {
	it("can run again over an existing install", () => {
		const root = tempDir();
		const opts = {
			root,
			rootfs,
			frontendDir: "/f",
			peerSecret: "x",
			backendPort: 38181,
			env: { DISABLE_RESOLVER: "1" },
		};
		assert.deepEqual(prepare(opts), { adminPort: 81 });
		const ranges = path.join(root, "etc/nginx/conf.d/include/ip_ranges.conf");
		fs.writeFileSync(ranges, "set_real_ip_from 192.0.2.0/24;\n");
		prepare(opts);
		assert.equal(fs.readFileSync(ranges, "utf8"), "set_real_ip_from 192.0.2.0/24;\n");
	});
});

describe("rotateLogs", () => {
	it("rotates large logs only and keeps a limited number", () => {
		const dir = tempDir();
		const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
		fs.writeFileSync(path.join(dir, "small_access.log"), "a");
		for (const content of ["first", "second", "third"]) {
			fs.writeFileSync(path.join(dir, "big_access.log"), content);
			assert.equal(rotateLogs(dir, { maxSize: 3, keep: 2 }), true);
		}
		assert.equal(read("big_access.log.1"), "third");
		assert.equal(read("big_access.log.2"), "second");
		assert.equal(fs.existsSync(path.join(dir, "big_access.log.3")), false);
		assert.equal(read("small_access.log"), "a");
	});

	it("empties backend.log in place", () => {
		const dir = tempDir();
		fs.writeFileSync(path.join(dir, "backend.log"), "lines");
		assert.equal(rotateLogs(dir, { maxSize: 3 }), false);
		assert.equal(fs.readFileSync(path.join(dir, "backend.log"), "utf8"), "");
		assert.equal(fs.readFileSync(path.join(dir, "backend.log.1"), "utf8"), "lines");
	});
});
