# whatsapp_suite1
# Higrev WhatsApp Marketing Suite

An end-to-end automated WhatsApp campaign management, contact segmentation, template messaging, and outreach analytics platform built with **Node.js**, **Express**, **SQLite / MySQL**, and **WhatsApp Business Cloud API**.

---

## Key Features

- **Campaign Orchestration & Scheduling (`server.js`, `wa.js`):** Create, schedule, and dispatch bulk WhatsApp marketing campaigns using Meta-approved templates and interactive CTA URL buttons with automatic UTM parameter tracking (`msmemart.com`).
- **Contact & Opt-Out Governance (`public/sample-contacts.csv`, `schema.sql`):** Import contacts via CSV, manage audience segments, track per-contact message history, and enforce automated opt-out/unsubscribe compliance.
- **Number & Delivery Checker (`checker.js`):** Pre-flight validation of WhatsApp recipient numbers and real-time delivery status monitoring.
- **Visual Template & Preset Builder (`public/presets.js`, `public/edit-template.css`):** Customize campaign templates with live preview styling and reusable presets.
- **Role-Based Authentication (`auth.js`, `public/login.html`):** Secure login portal protecting campaign controls, API credentials, and customer contact databases.
- **Dual Database Support (`db.js`, `scripts/migrate-sqlite-to-mysql.js`):** Runs out of the box with SQLite for rapid local development and includes a one-command migration script to MySQL for production workloads.
- **Automated End-to-End & Golden Tests (`tests/`):** Full test coverage verifying authentication (`test-auth-e2e.mjs`), template editing (`test-template-edit.mjs`), and API snapshot integrity (`verify-phase4.mjs`).

---

## Project Architecture

```text
whatsapp-marketing-suite/
├── server.js                         # Express server, REST API routes & campaign scheduler
├── wa.js                             # WhatsApp Business Cloud API integration & payload builder
├── db.js                             # Database connection & query abstraction layer
├── auth.js                           # Session & credential authentication middleware
├── checker.js                        # Recipient validation & health-check worker
├── schema.sql                        # Relational database schema (campaigns, contacts, templates, opt-outs)
├── scripts/
│   └── migrate-sqlite-to-mysql.js    # Production database migration utility
├── public/
│   ├── index.html                    # Main campaign & analytics dashboard
│   ├── app.js                        # Frontend state management & API client
│   ├── presets.js                    # Pre-configured marketing message & CTA templates
│   ├── login.html / login.js         # Authenticated entry portal
│   ├── sample-contacts.csv           # Sample CSV schema for bulk contact import
│   └── media/                        # Demo walkthroughs & brand assets
└── tests/                            # E2E auth, template editing & golden API regression tests
