# What's new

## v1.11.0 — 30 December 2026

- New: **Quick look.** Press the eye button on a file to see a log, text file or image on the page without downloading it first. Text has line numbers and a Copy text button.
- New: **Large text files show their first 1 MB.** The page says so, and Download still gets the whole file.
- New: **Web pages and drawings show as plain text.** HTML, SVG and XML files are never opened as pages, so nothing inside them runs.
- New: **The activity log records each quick look.** The entries are in the Activity window and in the CSV export.
- New: **Quick look can be turned off.** Set QUICK_LOOK to off and the eye button goes away.
- Changed: **Browsers are told not to guess file types.** Every answer from Pigeondrop now carries that instruction.

## v1.10.1 — 15 December 2026

- Fixed: **A bad web address no longer stops Pigeondrop.** A request with a broken address gets a plain "bad path" answer again, and Pigeondrop keeps running for everyone else. Version 1.10.0 was missing this fix.

## v1.10.0 — 15 December 2026

- New: **Upload a folder.** Drag a folder onto the page, or use the Upload folder button, and it arrives with its subfolders. You see what will be sent and what was left out before anything starts.
- New: **The activity log has a summary line for each folder upload.** It shows how many files were uploaded, blocked, skipped or failed.
- New: **The two folder limits can be set.** Use FOLDER_UPLOAD_MAX_DEPTH for how deep a folder may go and FOLDER_UPLOAD_MAX_FILES for how many files it may hold.
- New: **`--help` lists the settings.** Run `node server.js --help` to see the main settings and their defaults without starting the server.

## v1.9.1 — 15 December 2026

- Fixed: **A bad web address no longer stops Pigeondrop.** A request with a broken address now gets a plain "bad path" answer, and Pigeondrop keeps running for everyone else.

## v1.9.0 — 9 December 2026

- New: **Uploads resume.** If the connection drops partway through a big upload, Pigeondrop keeps what it already received and carries on from there instead of starting again. The upload shows when the connection was lost and when it will try again, and you can press Resume now.
- New: **The activity log says when an upload was resumed.** The entry shows how many times the upload had to carry on after a dropped connection.
- Changed: **Unfinished uploads are kept for a day.** After that they are removed. They never show in the file list, search or zip downloads.
- Changed: **Names ending in .part or .part.json are kept for unfinished uploads.** Files with such names can no longer be uploaded, and any already in the folder are hidden from the page.
- Changed: **Before you upgrade, check for files named *.part.** Files ending in .part are removed when Pigeondrop starts, as before, and files ending in .part.json are now hidden from the page. Move or rename any you want to keep.

## v1.8.0 — 16 November 2026

- New: **Activity log.** Pigeondrop now keeps a record of uploads, downloads, deletes, renames and settings changes, with the time, the address and the browser they came from. Open it from the Activity button, filter it, or export it as CSV.
- New: **Blocked and refused attempts are recorded.** Uploads the scanner stopped, and requests that were turned away, show in the log with the reason.
- New: **Downloads say whether they finished.** A download that was cut off is marked as such, and an upload that replaced a file is marked as replaced.

## v1.7.0 — 4 November 2026

- Changed: **Pigeonhole is now called Pigeondrop.** The page, the installers and the instructions use the new name. Existing installs keep working, and the installers keep updating them where they are.
- Changed: **The `pigeonhole` command is gone.** Run `pigeondrop` instead.

## v1.6.1 — 2 November 2026

- Changed: **The page heading reads Pigeonhole.** It is no longer shown in capitals.

## v1.6.0 — 2 November 2026

- New: **Filter the file list by name.** Type in the box above the list to show only the files and folders whose names contain what you typed.

## v1.5.1 — 16 October 2026

- Changed: **Pigeonhole's code now lives at github.com/cventour/pigeondrop.** Old links and install commands still work.

## v1.5.0 — 16 October 2026

- New: **Run it with npx.** `npx pigeondrop` starts Pigeonhole in the folder you are in, with nothing to install. Its files and settings stay in that folder.

## v1.4.0 — 16 October 2026

- New: **Pigeonhole has an icon.** It shows in the browser tab and beside the page heading.

## v1.3.0 — 14 October 2026

- New: **Verify the certificate can be turned off.** For a scanner with a self-signed certificate on a network you trust, the connection is still encrypted.
- Changed: **TLS failures say why.** Test connection, uploads and Save explain what is wrong with the scanner's certificate or connection and what to change.

## v1.2.0 — 14 October 2026

- New: **Scan over ICAPS.** Settings has a TLS option for ICAP servers that only accept encrypted connections. The server's certificate is checked, and the test explains when it is not trusted.

## v1.1.1 — 2 October 2026

- Fixed: **Settings could not be saved when Pigeonhole runs as a hardened systemd service.** They are now kept in the service's own state folder, and if a folder cannot be written the message says what to change.

## v1.1.0 — 2 October 2026

- New: **Scan uploads with an ICAP server.** Open Settings, enter the server, and every upload is checked before it appears in the list. Files the scanner blocks are discarded and the threat is named.
- New: **Test connection.** Settings can check a server before you save it, including whether it is able to scan.
