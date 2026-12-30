<img src="icon.svg" width="88" alt="Pigeondrop icon: a wall of arched pigeonholes, one holding a letter">

# Pigeondrop

A file drop you can stand up in a minute. Put files in, let people take
them out, and take back whatever they leave you.

Useful when a group needs a shared drop: distributing builds, installers or
documents to a handful of machines, and collecting files back from them
without email, chat attachments or a cloud account.

Drag files in or browse for them, with a progress bar on each. Browse folders,
rename, delete, download, make folders. Tick several items to download them
together; a folder, or any selection of more than one file, arrives as a
single zip, streamed as it is built. Optionally, every upload is checked by
an ICAP virus scanner before it appears. That is the whole feature list and it
is meant to stay short.

**No dependencies.** Node's standard library and nothing else. No install
step, no lockfile, nothing to update when someone else's package goes wrong.

## Requirements

Node 20 or newer, on any platform it runs on. That is the entire list.

```
node --version
```

## Quickest: npx

```bash
npx pigeondrop
```

Runs it from the folder you are in and serves `./files`, created if missing.
Open http://localhost:3001. Changes made on the Settings page are kept in
`./settings.json`. The variables under [Configuration](#configuration) work
the same way:

```bash
REPO_ROOT=/srv/files PORT=8080 npx pigeondrop
```

On Windows, set them first, as in
[Serve a folder you already have](#serve-a-folder-you-already-have-1), then
run `npx pigeondrop`.

To keep it installed rather than fetched each time, `npm install -g pigeondrop`
and then run `pigeondrop`.

For anything longer-lived, follow whichever section below matches your
machine. Each one is self-contained: install, run, share, keep running.

---

# macOS and Linux

Also WSL, and anything else with bash.

## Install it

```bash
curl -fsSL https://raw.githubusercontent.com/cventour/pigeondrop/main/install.sh -o install.sh
```

Read it — it is about a hundred lines and does nothing surprising. Then:

```bash
bash install.sh
```

It installs to `~/pigeondrop`, checks your Node version, and starts the
server. Open http://localhost:3001.

Options:

| Option | Meaning |
|---|---|
| `--dir` | Where to install. Default `~/pigeondrop`. |
| `--root` | The directory to serve. Default `<install dir>/files`. |
| `--port` | Default `3001`. |
| `--host` | Bind address. Default `127.0.0.1`. |
| `--title` | Page heading. |
| `--no-start` | Install without starting. |

So to serve a folder you already have, to the whole network:

```bash
bash install.sh --root /srv/files --host 0.0.0.0
```

Run the script again later and it updates the copy it installed.

## Run it by hand

The script saves typing, not much else. The manual version is three lines:

```bash
git clone https://github.com/cventour/pigeondrop.git
cd pigeondrop
node server.js
```

Files land in `./files`, created on first run.

`node server.js --help` lists the settings and exits.

## Serve a folder you already have

Configuration is environment variables. Set them inline for one run:

```bash
REPO_ROOT=/srv/files node server.js
```

Or for the whole shell session:

```bash
export REPO_ROOT=/srv/files REPO_TITLE="Team Drop"
```

The path can be anywhere the user running the process can read and write — an
external drive, a home directory, a network mount.

## Let other machines reach it

It binds `127.0.0.1`, so by default only this machine can reach it. To open it
to the network, bind all interfaces:

```bash
HOST=0.0.0.0 PORT=3001 REPO_ROOT=/srv/files node server.js
```

Find the address to hand out — macOS:

```bash
ipconfig getifaddr en0
```

Linux:

```bash
hostname -I
```

Others open `http://<that-address>:3001`. Read
[There is no authentication](#there-is-no-authentication) before you do this.

## Keep it running

The shell that started it owns it. To survive a closed terminal:

```bash
nohup env REPO_ROOT=/srv/files node server.js > pigeondrop.log 2>&1 &
```

**Linux, with systemd.** Save as `/etc/systemd/system/pigeondrop.service`:

```ini
[Unit]
Description=Pigeondrop
After=network.target

[Service]
Type=simple
User=pigeondrop
WorkingDirectory=/opt/pigeondrop
ExecStart=/usr/bin/node /opt/pigeondrop/server.js
Environment=REPO_ROOT=/srv/files
# A place the service may write its settings, which ProtectSystem=strict
# would otherwise refuse. Pigeondrop finds it by itself: /var/lib/pigeondrop.
StateDirectory=pigeondrop
# Quote any value containing a space: systemd splits unquoted ones.
Environment="REPO_TITLE=Team Drop"
Restart=on-failure

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/srv/files

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now pigeondrop
```

```bash
systemctl status pigeondrop
```

**macOS, with launchd.** Save as
`~/Library/LaunchAgents/com.pigeondrop.plist`, with your own paths — launchd
does not expand `~`, and needs the full path to node:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>              <string>com.pigeondrop</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/Users/you/pigeondrop/server.js</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>REPO_ROOT</key>        <string>/Users/you/Shared</string>
    <key>REPO_TITLE</key>       <string>Team Drop</string>
  </dict>
  <key>RunAtLoad</key>          <true/>
  <key>KeepAlive</key>          <true/>
  <key>StandardErrorPath</key>  <string>/tmp/pigeondrop.log</string>
</dict>
</plist>
```

`which node` gives the path to use. Then load it:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.pigeondrop.plist
```

```bash
launchctl print gui/$(id -u)/com.pigeondrop
```

To stop it for good:

```bash
launchctl bootout gui/$(id -u)/com.pigeondrop
```

---

# Windows

PowerShell throughout. Every command works in Windows PowerShell 5.1 and in
PowerShell 7.

## Install it

```powershell
irm https://raw.githubusercontent.com/cventour/pigeondrop/main/install.ps1 -OutFile install.ps1
```

Read it — it is about a hundred lines and does nothing surprising. Then:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Windows blocks downloaded scripts by default, which is why that is longer than
`.\install.ps1`. It applies to this one run and changes nothing on the machine.

It installs to `$HOME\pigeondrop`, checks your Node version, and starts the
server. Open http://localhost:3001.

Options:

| Option | Meaning |
|---|---|
| `-Dir` | Where to install. Default `$HOME\pigeondrop`. |
| `-Root` | The directory to serve. Default `<install dir>\files`. |
| `-Port` | Default `3001`. |
| `-Bind` | Bind address. Default `127.0.0.1`. |
| `-Title` | Page heading. |
| `-NoStart` | Install without starting. |

So to serve a folder you already have, to the whole network:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Root D:\files -Bind 0.0.0.0
```

The switch is `-Bind` rather than `-Host` because `$Host` is a variable
PowerShell reserves for itself.

Run the script again later and it updates the copy it installed.

## Run it by hand

The script saves typing, not much else. The manual version is three lines:

```powershell
git clone https://github.com/cventour/pigeondrop.git
cd pigeondrop
node server.js
```

Windows does not ship with git, so on a fresh machine that first line fails.
Take the zip instead — this needs nothing that is not already there:

```powershell
irm https://github.com/cventour/pigeondrop/archive/refs/heads/main.zip -OutFile pigeondrop.zip
Expand-Archive pigeondrop.zip -DestinationPath .
cd pigeondrop-main
node server.js
```

Files land in `.\files`, created on first run.

`node server.js --help` lists the settings and exits.

## Serve a folder you already have

Configuration is environment variables. PowerShell sets them on their own line —
the `REPO_ROOT=... node server.js` form you see in Unix instructions is not
valid here:

```powershell
$env:REPO_ROOT = "D:\files"
node server.js
```

They last as long as the window. To set one for good, for your account:

```powershell
[Environment]::SetEnvironmentVariable("REPO_ROOT", "D:\files", "User")
```

Open a new PowerShell window for that to take effect.

## Let other machines reach it

It binds `127.0.0.1`, so by default only this machine can reach it. To open it
to the network, bind all interfaces:

```powershell
$env:HOST = "0.0.0.0"; $env:REPO_ROOT = "D:\files"; node server.js
```

Find the address to hand out:

```powershell
Get-NetIPAddress -AddressFamily IPv4 | Where-Object IPAddress -notlike '127.*' | Select-Object InterfaceAlias, IPAddress
```

Windows Firewall will block the port even once it is bound, and the prompt is
easy to miss. Allow it from an **administrator** PowerShell:

```powershell
New-NetFirewallRule -DisplayName "Pigeondrop" -Direction Inbound -Protocol TCP -LocalPort 3001 -Action Allow
```

Others open `http://<that-address>:3001`. Read
[There is no authentication](#there-is-no-authentication) before you do this.

To close it again afterwards:

```powershell
Remove-NetFirewallRule -DisplayName "Pigeondrop"
```

## Keep it running

The window that started it owns it. To put it in the background for this
session:

```powershell
$p = Start-Process node -ArgumentList "server.js" -WorkingDirectory "$HOME\pigeondrop" -WindowStyle Hidden -PassThru
```

`-PassThru` hands back the process, so you can stop it again:

```powershell
Stop-Process -Id $p.Id
```

To survive a reboot, register a scheduled task from an **administrator**
PowerShell. Install it somewhere outside your profile first, since the task
runs as SYSTEM:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Dir C:\pigeondrop -NoStart
```

Set every setting you need machine-wide, because SYSTEM does not see your
account's variables:

```powershell
[Environment]::SetEnvironmentVariable("REPO_ROOT", "D:\files", "Machine")
[Environment]::SetEnvironmentVariable("HOST", "0.0.0.0", "Machine")
```

```powershell
$action  = New-ScheduledTaskAction -Execute (Get-Command node).Source -Argument "server.js" -WorkingDirectory "C:\pigeondrop"
$trigger = New-ScheduledTaskTrigger -AtStartup
Register-ScheduledTask -TaskName Pigeondrop -Action $action -Trigger $trigger -User SYSTEM -RunLevel Highest
```

`(Get-Command node).Source` resolves the full path to node.exe, because SYSTEM
does not necessarily share your `PATH`.

Start it now rather than waiting for a reboot:

```powershell
Start-ScheduledTask -TaskName Pigeondrop
```

```powershell
Get-ScheduledTask -TaskName Pigeondrop | Get-ScheduledTaskInfo
```

A `LastTaskResult` of `267009` is not an error — it is `0x41301`, "the task is
currently running", which is what you want to see.

Stop it, or remove it entirely:

```powershell
Stop-ScheduledTask -TaskName Pigeondrop
```

```powershell
Unregister-ScheduledTask -TaskName Pigeondrop -Confirm:$false
```

---

## Configuration

All optional, all environment variables, identical on every platform.

| Variable | Default | Purpose |
|---|---|---|
| `REPO_ROOT` | `./files`, in the working directory | The directory it manages. Created if missing. |
| `HOST` | `127.0.0.1` | Bind address. Loopback by default, on purpose. |
| `PORT` | `3001` | |
| `REPO_TITLE` | `Pigeondrop` | Page title and heading |
| `REPO_SUBTITLE` | `Drop files in. Take files out.` | Line under the heading |
| `SETTINGS_FILE` | `$STATE_DIRECTORY/settings.json` under systemd, else `settings.json` beside `server.js` (in the working directory when run through npx or a global install) | Where changes made on the Settings page are kept. Mode 600; not in the managed directory. It must be somewhere the service can write. |
| `ACTIVITY_LOG` | on | `off` stops the [activity log](#activity-log) |
| `ACTIVITY_LOG_MAX_BYTES` | `10485760` (10 MB) | Size at which the activity log is rotated |
| `QUICK_LOOK` | on | `off` turns [Quick look](#quick-look) off |
| `PARTIAL_UPLOADS_MAX` | `16` | How many unfinished [resumable uploads](#design-notes) the server holds at once. A new one is refused with 429 until another finishes or expires. |
| `PARTIAL_TTL_HOURS` | `24` | Hours of inactivity after which an unfinished upload is removed |
| `FOLDER_UPLOAD_MAX_DEPTH` | `16` | How many folder levels an [uploaded folder](#upload-a-folder) may go below the served folder. Deeper files are left out. |
| `FOLDER_UPLOAD_MAX_FILES` | `5000` | How many files one folder upload may hold. Whole numbers above zero only; anything else means the default. |
| `TRUST_PROXY` | `off` | `on` logs the last `X-Forwarded-For` address, the one your proxy added, as the client. It trusts a single proxy that you control; turn it on only behind one. |

Branding is configuration rather than code, so one copy serves any deployment.

How you set them is the only thing that differs:

| | macOS and Linux | Windows |
|---|---|---|
| One run | `REPO_ROOT=/srv/files node server.js` | `$env:REPO_ROOT = "D:\files"` then `node server.js` |
| This session | `export REPO_ROOT=/srv/files` | `$env:REPO_ROOT = "D:\files"` |
| Permanently | put the `export` in `~/.zshrc` or `~/.bashrc` | `[Environment]::SetEnvironmentVariable("REPO_ROOT", "D:\files", "User")` |

## Scan uploads with ICAP

**Settings** in the toolbar points Pigeondrop at an ICAP server (MetaDefender
ICAP Server, c-icap with ClamAV, anything that speaks ICAP `REQMOD`). Each
upload is sent there once it has arrived, and appears in the listing only if
the scanner passes it. A blocked file is deleted and the upload card shows the
threat name.

| Field | Meaning |
|---|---|
| Server, Port | Where the ICAP server listens. 1344 is the standard port. |
| Service | The ICAP service name, the last part of `icap://host:1344/service`. |
| Timeout | Seconds to wait for the scanner before giving up. |
| Use TLS (ICAPS) | Connect over TLS. The port switches to 11344, the usual ICAPS port, unless you set another. |
| Verify the certificate | On (the default): the scanner's certificate must be valid and match Server. Off: the link is still encrypted, but any certificate is accepted. |
| Reject the upload if the scanner cannot be reached or cannot scan | On (the default): such an upload is refused. Off: it is kept, and the page says it was not scanned. |

**Test connection** asks the server what it is and then scans a few harmless
bytes, so it also catches a server that answers but cannot scan, such as one
with no licence. It uses the values in the form, so a server can be checked
before saving.

If the certificate is self-signed or issued by a private CA, either start
Pigeondrop with `NODE_EXTRA_CA_CERTS` set to that CA's PEM file, or turn off
**Verify the certificate**. Use the name the certificate was issued for as
Server.

When a TLS connection fails, Test connection, the upload card and the message
after Save all say why in plain words: an expired or self-signed certificate, a
certificate for another name, a CA this server does not trust, no TLS version in
common, a scanner that wants a client certificate, or a port that does not
speak TLS (or the other way round).

Only uploads are scanned. Files already in the folder, or put there by other
means, are not.

## Upload a folder

Drag a folder onto the drop zone, or click **Upload folder** in the toolbar,
between **New folder** and **Upload files**. It lands, with its subfolders,
under the folder you are in. Dropping `agent-2.4.1` while in `/builds` gives
`/builds/agent-2.4.1/...`. If that folder already exists, the files are added
to it. One folder at a time: a folder dropped together with files, or two
folders, is refused. Dropping plain files works as before.

Nothing is sent yet. A panel under the toolbar shows how many files and
folders there are, the total size, where they will go, and what was left out.

**Left out by default.** Hidden and system files: anything whose name starts
with a dot (`.git`, `.env`, `.DS_Store`, `.gitignore`), plus `Thumbs.db`,
`desktop.ini`, `ehthumbs.db`, `__MACOSX`, `$RECYCLE.BIN` and
`System Volume Information`. They are rarely what you meant to share, and a
`.env` or `.git` can hold secrets. Untick **Leave out hidden and system
files** to include them. Hidden files sent this way are stored, but the file
list never shows names that start with a dot, so they do not appear there. The
summary says so.

**Always left out,** with the reason shown: names the server refuses (ending
in `.part` or `.part.json`, too long, or with characters that are not
allowed), files deeper than the depth limit, and empty folders. Empty folders
are not created. File names that contain a literal `%` followed by two hex
digits, such as `report%20final.pdf`, are left out too.

**Skip or replace.** By default a file that already exists is skipped and
counted, never overwritten silently. Tick **Replace files that are already
there** to replace it.

Each file goes through the normal upload. It is scanned by the ICAP server
first, when scanning is on, and resumed after a dropped connection. A file the
scanner blocks gets its own red card with the scanner's reason. If its
folders were new, they stay behind, empty or holding the other files.

One summary card follows the whole folder: file N of M, bytes, and how many
were scanned or uploaded, blocked, skipped or failed. If some files could not
finish, it offers to continue with only those. Files already sent are not sent
again.

Two limits, set with [environment variables](#configuration):
`FOLDER_UPLOAD_MAX_DEPTH`, 16 folder levels below the served folder, and
`FOLDER_UPLOAD_MAX_FILES`, 5000 files in one folder upload. They show in
`/api/config` as `folderUpload`.

**For scripts.** A plain `PUT /api/upload/<path>`, with or without `id`,
`offset` or `mode`, is unchanged and still creates missing parent folders as
before. The `folder=<id>` parameter is what the page uses for folder uploads.
It needs a list declared first through `POST /api/folder-check`, and is not
meant for scripts.

## Quick look

The eye button on a file shows it on the page, without downloading it first.

**Text** gets line numbers and a **Copy text** button: `.log`, `.txt`, `.json`,
`.jsonl`, `.ndjson`, `.csv`, `.tsv`, `.conf`, `.cfg`, `.ini`, `.md`,
`.markdown`, `.yaml`, `.yml`, `.toml`, `.sh`, `.py`, `.js`, `.mjs`, `.cjs`,
`.ts`, `.css`, `.sql`, `.ps1`, `.eml`, `.html`, `.htm`, `.xhtml`, `.shtml`,
`.svg`, `.xml`, `.xsl`, `.xslt`, `.xsd`, `.rss`, `.atom` and `.plist`. HTML,
SVG, XML and Markdown show as plain text, and nothing in a file is run. Only the
first 1 MB of a larger file is shown, and that part is what **Copy text**
copies.

**Images** are `.png`, `.jpg`, `.jpeg`, `.gif` and `.webp`.

Anything else says `No preview, download it instead.` So does an image whose
contents do not match its name, and a text file that looks binary: one with a
NUL byte, many other control bytes, or too much that is not UTF-8.

Each preview is logged as `view` in the [activity log](#activity-log), and a
refused one with the result `no_preview`. Set `QUICK_LOOK=off` to turn Quick
look off: the eye button goes away and `/api/view` returns 404.

## Activity log

Pigeondrop appends one line to `activity.log` for each upload, download, delete,
rename, new folder and settings change, for each upload the scanner blocked
or could not scan, and for each request that was refused (a name already taken,
a bad path). A [quick look](#quick-look) is logged as `view`. A download is logged when it ends, as completed or aborted with
the bytes sent. An upload that replaced a file says so. An upload that was resumed after a dropped connection carries `resumed: N` when it was resumed N times, and the page shows it as "resumed N×". A whole [folder upload](#upload-a-folder) also gets one line of its own, `upload_folder`, shown as "folder upload" and listed under the Uploads filter. Its path is the destination folder, and it counts the files, how many were uploaded, blocked, skipped and failed, the bytes, and what was left out. Each line has the time, the client IP, the browser's user
agent and the path inside the served folder. Open it from the Activity button,
filter it, and export it as CSV.

The file lives next to `settings.json`: `/var/lib/pigeondrop/activity.log`
under systemd. When it passes 10 MB (`ACTIVITY_LOG_MAX_BYTES`) it is renamed to `activity.log.1`,
replacing any older one, and a new file starts. Settings changes are logged as
before and after; a field that holds a secret is logged as changed, never with
its value.

Set `ACTIVITY_LOG=off` to turn it off: nothing is written, the Activity button
disappears and `/api/activity` returns 404.

It is a record, not proof of identity. The address is the one the connection
came from, so behind a proxy it is the proxy's, and addresses can be shared or
spoofed. With `TRUST_PROXY=on` the address is the last one in `X-Forwarded-For`, the one
a single proxy that you control added, and the connection's own address is kept
as `peer`. Earlier entries are written by the client and are ignored. If the
header is missing or not an address, the connection's address is used and the
line is marked `fwd_invalid`. Turn it on only behind such a proxy: otherwise any
client can write whatever address it likes into the log.

The log holds client IPs and file names, so treat it as personal data.

## There is no authentication

Read that again before you expose it. Anyone who can reach it can upload,
rename and delete. Pigeondrop assumes it sits on a network you trust — a home
or office LAN, a VPN, a lab segment.

That is a scope decision, not an oversight. Authentication done badly is worse
than none, so it does none and says so plainly.

It binds `127.0.0.1` by default so that exposing it takes a decision.

## Safety

Every client-supplied path is resolved and checked against the root before
use, so `../../etc` lands inside the managed directory rather than outside it.
Names for rename and mkdir must be a single path component — a separator is
refused rather than stripped. Filenames render as text, never as markup.

Every response sends `X-Content-Type-Options: nosniff`, so a browser does not
guess a file's type. [Quick look](#quick-look) responses also send a sandbox
`Content-Security-Policy`.

Because anyone who can reach the page can open Settings, they can also make
the server connect to any host and port, which is a way to probe the network
it sits on, and can turn scanning off. Another reason to keep it on a network
you trust.

None of that substitutes for the authentication it does not have.

## Design notes

Three choices worth explaining, because each looks wrong at first glance.

**Uploads are a raw `PUT` body, not `multipart/form-data`.** Multipart is the
conventional answer and would need a parser — the one dependency this would
otherwise have. A raw body streams straight to disk, so a four-gigabyte file
never lands in memory, and there is nothing to audit or update.

**Uploads use `XMLHttpRequest`, not `fetch`.** `fetch` still cannot report
upload progress. A large upload with no progress bar is indistinguishable from
a hang, so XHR stays until browsers fix that.

**Uploads can resume.** The page gives each upload a random id and writes
to `<name>.<id>.part` beside the target, with a small `.part.json` sidecar. If
the connection drops, the bytes already received are kept. The page asks the
server how many it holds and sends the rest from there. The whole file is
scanned once, after the last byte, and only then renamed to its real name, so
a half-sent file never looks complete and a file being scanned is never
downloadable. Unfinished uploads are hidden from listing, search, zips and
every file operation, and they survive a restart. One that has seen no activity
for `PARTIAL_TTL_HOURS` is removed; the check runs about every 15 minutes. Names
ending in `.part`, `.part.json` or `.part.json.tmp` (any case), or in a
32-character hex id, are refused so they cannot collide with these files, and
so are names too long to carry the partial suffix (over about 208 bytes).

There is no time limit on an upload as a whole, so a slow link can still send a
large file. An upload that sends no data at all for two minutes is cut, and
what had arrived is kept so it can resume. The wait for the scanner after the
last byte does not count.

If you upgrade a folder that already holds files or folders named `*.part` or
`*.part.json` (any case), they are now hidden. They cannot be downloaded,
renamed or deleted from the page; remove them on the server if you want them
gone.

The upload id is the only key to an unfinished upload. On plain HTTP, anyone
who can read the network traffic can see it and could continue or interfere
with that upload. Like the rest of the app, this is for trusted lab networks.

**For scripts.** An upload without `id` works exactly as before, one `PUT` of
the raw body to `/api/upload/<path>`, with nothing kept if it fails. To make it
resumable, add `id` (32 hex characters), `size` and `lastModified` to the query:

```
PUT  /api/upload/<path>?id=<id>&size=<bytes>&lastModified=<ms>
HEAD /api/upload/<path>?id=<id>&size=<bytes>&lastModified=<ms>
PUT  /api/upload/<path>?id=<id>&size=<bytes>&lastModified=<ms>&offset=<held>
```

`HEAD` answers with `X-Upload-Offset`, the bytes held, or 404 if nothing is held.
For a few minutes after an upload finishes it answers with the full size, so a
client that missed the final reply can see that the file is already saved. It
also returns `X-Upload-State`: `open`, `scanning` or `saved`. `saved` covers a
stored blocked or failed result too, which a result request (an empty `PUT` at
`offset` = `size`) returns as stored. A
`HEAD` with a bad query is 400. The first `PUT` needs a `Content-Length` equal
to `size` (411 without one). The second `PUT` sends only the bytes from
`offset`, with a matching `Content-Length`. Without an `id`, a stray `size`,
`lastModified` or `offset` gets 400, and so does any repeated parameter. Errors: 400 bad request, 404 unknown upload, 409 resume
mismatch (the reply says what is `held`) or file exists, 411 no length, 413 too
large, 429 too many unfinished uploads, 507 disk full, and 422 or 502 for a
scan verdict.

## Licence

MIT.
