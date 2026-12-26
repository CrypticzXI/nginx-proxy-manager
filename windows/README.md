# Nginx Proxy Manager for Windows

An installer (MSI) that runs Nginx Proxy Manager on Windows 10/11 and Windows Server 2016 or newer
(64-bit), without Docker.

## Install

1. Free ports 80 and 443 if something else (IIS, Skype, another web server) uses them.
2. Run the MSI. It is not code signed, so SmartScreen warns about an unknown publisher.
3. The admin interface opens at <http://localhost:81>. Create your admin account there.

The installer adds:

- a service, **Nginx Proxy Manager**, that starts with Windows and runs nginx and the backend
- an icon next to the clock to open the admin interface and start, stop or restart the service
- a Windows Firewall rule for incoming TCP on ports 80 and 443

Everything it stores is in `C:\ProgramData\NginxProxyManager`, which only administrators and the
service can read. Uninstalling keeps that directory; delete it by hand to start over.

## Settings

Choose **Edit settings** from the icon, then **Restart**. `settings.env` takes the same variables as
the Docker image. The ones specific to Windows are:

| Variable | Default | |
| --- | --- | --- |
| `NPM_ADMIN_LISTEN` | `127.0.0.1` | IPv4 address of the admin interface. `0.0.0.0` allows other computers; also open the port in Windows Firewall. |
| `BACKEND_PORT` | `38181` | Local port between nginx and the backend. Change it if it is taken. |

## Differences from the Docker image

- **No UDP streams.** nginx for Windows doesn't support them. A stream with UDP on shows an error;
  use TCP only.
- nginx for Windows is meant for light use: one worker process and at most 1024 connections.
- Custom nginx config goes in `C:\ProgramData\NginxProxyManager\data\nginx\custom`. Paths in your own
  config are used as they are, so write `C:/ProgramData/NginxProxyManager/data/...` and not `/data/...`.
- Streams on other ports need their own Windows Firewall rule.
- Certbot is bundled, but its authors stopped supporting Windows in 2024. DNS challenge plugins that
  have to be compiled won't install.

## When something is wrong

**View service log** from the icon shows why nginx or the backend doesn't start.
`bind() to 0.0.0.0:80 failed` means that another program uses the port;
`netstat -abno` (as administrator) shows which.

## Build

The MSI is built on Linux. On Debian or Ubuntu:

```bash
apt-get install curl libmono-system-serviceprocess4.0-cil libmono-system-windows-forms4.0-cil \
  mono-mcs msitools python3-pip unzip wixl zstd
cd frontend && yarn install && yarn locale-compile && yarn build && cd ..
./windows/build-msi
```

The versions and checksums of everything that is downloaded are at the top of `build-msi` and in
`certbot-requirements.txt`. The result is `windows/build/nginx-proxy-manager-<version>-x64.msi`.

Tests: `node --test 'windows/test/*.test.js'`

## How it works

`npm-service.exe` (`src/Service.cs`) runs as its own unprivileged account and starts
`supervisor.js`, which writes the nginx config from `docker/rootfs` (`prepare.js`) and then keeps nginx
and the backend running. The backend finds its files through `NPM_ROOT` (`backend/lib/paths.js`):
`/data` in the Docker image is `%NPM_ROOT%/data` here.
