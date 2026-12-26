# Security Policy — Clobr Kove (`v1.0.1`)

**Made by Clobr** &middot; Copyright (c) 2026 **Clobr Contributors**

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.0.1` | Yes (Active Hardened Release) |
| `< 1.0.1` | Upgrade to `1.0.1` |

## Security Architecture Highlights

- **Authenticated Gateway & Strict CSP**: Requires verified identity gateway headers, `Origin` + `X-Kove: 1` anti-CSRF verification, and `default-src 'none'` CSP with device-local `Blob` media/PDF rendering.
- **Worker SSRF & Dangerous URI Guard**: Blocks `javascript:`, `data:`, `vbscript:`, and `file:` URIs in room messages/queues and enforces `https://`-only external URL validation blocking `localhost`, RFC1918, CGNAT (`RFC 6598 CGNAT`), cloud metadata (`169.254.0.0/16`), and private IPv6 ranges.
- **Signed Theater Capability Tokens & Parameterized D1 SQL**: Uses HMAC-SHA256 signed host/guest capability tokens for locked theater clock/queue control and 100% parameterized `.bind(...)` D1 SQL statements.

## Reporting a Vulnerability

Please **do not open public GitHub issues** for suspected security, cryptographic, or isolation vulnerabilities.

Report vulnerabilities privately through either official channel:
1. **GitHub Private Vulnerability Reporting**: `https://github.com/Clobrlm/kove/security/advisories/new`
2. **Clobr Security Disclosure Portal**: `https://clobrlm.com/security`

Include reproduction steps, affected version/commit SHA, and platform details. We acknowledge verified reports within 48 hours and coordinate patched releases and advisories with credit to reporters.
