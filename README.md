# Nagar Rakshak — Project Bible & System Architecture

## PHASE 0 — PROBLEM STATEMENT AND PROJECT FOUNDATION

### 0.1 Project Identity
- **Project Name:** Nagar Rakshak (Guardian of the City)
- **One-line Definition:** An AI-powered civic command platform that transforms unstructured citizen complaints into prioritized, evidence-backed development proposals.
- **Repository Purpose:** Serve as the source code for the frontend application and backend AI pipeline.
- **Current Maturity:** Phase 12 of Technical Transformation Execution Blueprint completed.
- **Implementation Status:** [CONFIRMED] Active AI pipeline using Supabase Edge Functions and new role hierarchy.

### 0.2 Executive Overview
Nagar Rakshak bridges the gap between citizens reporting local issues (potholes, streetlights) and municipal authorities who need structured data to act. It replaces manual ticketing with an automated pipeline that ingests reports, clusters them geographically, fuses external dataset evidence (LGD, Census), and assigns a priority score using AI.

### 0.3 Real-World Background
Citizens often report the same civic issue multiple times across different channels. Authorities struggle to prioritize these reports due to lack of context (e.g., population density, proximity to schools). Nagar Rakshak solves this by automatically clustering similar issues and attaching contextual evidence to generate actionable "proposals".

### 0.4 Formal Problem Statement
Municipal authorities lack a data-driven mechanism to triage and prioritize unstructured civic complaints at scale, leading to inefficient resource allocation and decreased citizen trust.

### 0.5 Why the System Is Needed
- **Citizens:** Need transparency and proof that their voice contributes to actual development.
- **MP / Authorities:** Need a summarized, prioritized list of issues (proposals) rather than a flood of raw complaints.

### 0.7 Proposed Solution
A unified platform where citizens report issues via a mobile-responsive web app. The platform features a **multilingual AI pipeline** capable of processing submissions in regional languages (e.g., Telugu, Hindi, Hinglish). Instead of relying on manual language selection or a separate translation API, the Gemini NLP prompt automatically detects the language and extracts features simultaneously. The pipeline natively interprets these regional dialects, outputs structured JSON in English, clusters duplicates, fetches external evidence, and scores the proposal for staff review on a dedicated dashboard.

### 0.10 Stakeholders and Actors
| Actor | Purpose | Main Actions | Status | Evidence |
|-------|---------|--------------|--------|----------|
| `citizen` | Report issues | Submit photos/voice notes, view map | [CONFIRMED] | `0002_new_role_enum.sql`, `App.jsx` |
| `mp_staff` | Triage proposals | Review AI scores, override priority | [CONFIRMED] | `App.jsx` (`/staff/proposals`) |
| `mp` | Sign-off | View top proposals | [CONFIRMED] | `0002_new_role_enum.sql` |
| `analyst` | Audit AI | Review datasets and AI explanations | [CONFIRMED] | `0002_new_role_enum.sql` |
| `district_authority_liaison` | Coordinate | View assigned proposals | [CONFIRMED] | `0002_new_role_enum.sql` |
| `administrator` | System config | Manage weights and users | [CONFIRMED] | `App.jsx` (`/staff/settings/weights`) |

---

## PHASE 1 — COMPLETE SYSTEM WORKFLOW

### 1.1 System Workflow Overview
Citizen Submit → Ingest (Edge Function) → AI Feature Extraction (Gemini) → Geo-Resolution (LGD Mapping) → Clustering → Evidence Fusion → Priority Computation → AI Explanation → Staff Dashboard Review.

### 1.4 Authentication Workflow
User → Supabase Auth (Email/Password) → `public.users` trigger updates role → Route Guard (`ProtectedRoute`) grants access based on `role`.

---

## PHASE 2 — FEATURE AND REQUIREMENTS BIBLE

### 2.1 Complete Feature Inventory
| ID | Feature | Actor | Route | Data | Status |
|----|---------|-------|-------|------|--------|
| F1 | Citizen Submission | `citizen` | `/report` | `citizen_submissions` | [CONFIRMED] |
| F2 | AI Triage | System | Edge Fn | `extract-features` | [CONFIRMED] |
| F3 | Clustering | System | Edge Fn | `theme_clusters` | [CONFIRMED] |
| F4 | Priority Engine | System | Edge Fn | `priority_scores` | [CONFIRMED] |
| F5 | Staff Review | `mp_staff` | `/staff/proposals` | `development_proposals` | [CONFIRMED] |
| F6 | Civic Map | `citizen` | `/map` | Deck.gl / MapLibre | [CONFIRMED] |

---

## PHASE 3 — COMPLETE INFORMATION ARCHITECTURE AND SITEMAP

### 3.1 Full Sitemap
- `/` (Landing)
- `/login`, `/signup` (Auth)
- `/dashboard` (Citizen Home)
- `/report` (Submission Form)
- `/feed` (Civic Pulse)
- `/map` (Ward Map)
- `/staff/clusters` (Staff - Review Clusters)
- `/staff/evidence` (Staff - Review Datasets)
- `/staff/settings/weights` (Admin - Priority Weights)
- `/staff/proposals` (Staff - Main Proposal Dashboard)
- `/staff/proposals/:id` (Staff - Proposal Details)
- `/staff/audit-log` (Staff - Human Overrides Audit)

---

## PHASE 4 — FRONTEND ARCHITECTURE

### 4.1 Frontend Stack
| Technology | Purpose | Evidence |
|------------|---------|----------|
| React 19 | UI Component Library | `package.json` |
| Vite 8 | Build Tool | `vite.config.js` |
| Tailwind CSS 3 | Styling | `tailwind.config.js` |
| React Router 7 | Client-side Routing | `src/App.jsx` |
| Zustand 5 | State Management | `package.json` |
| Deck.gl 9 / MapLibre | WebGL Maps | `package.json` |

---

## PHASE 5 — BACKEND AND BUSINESS LOGIC

### 5.1 Backend Model
Serverless architecture using **Supabase** (Postgres + Auth + Storage) and **Supabase Edge Functions** (Deno) for the AI pipeline.

### 5.2 Service Layer (Edge Functions)
1. `ingest-submission`
2. `extract-features` (Calls Gemini): Converts unstructured, multilingual text (and photos) into standardized English JSON. The prompt explicitly asks the LLM to identify the language and output a `detected_language` field. This allows Gemini to natively detect, process, and translate regional dialects in a single pass without needing a manual frontend dropdown or a dedicated translation API.
3. `resolve-geography`
4. `cluster-submissions`
5. `fuse-evidence`
6. `compute-priority`
7. `generate-explanation` (Calls Gemini)
8. `log-override`

---

## PHASE 6 — COMPLETE API AND EXTERNAL INTEGRATION BIBLE

### 6.1 API Inventory
| API/Service | Purpose | Called From | Auth Method |
|-------------|---------|-------------|-------------|
| Supabase | DB/Auth/Storage | Frontend (`supabase-js`) | Anon Key / Session JWT |
| Google Gemini 1.5 | AI Extraction/Explanation | Edge Functions | `GEMINI_API_KEY` Secret |
| Mapbox / MapTiler | Map Basemaps | Frontend | `VITE_MAPBOX_TOKEN` |

---

## PHASE 7 — DATABASE BIBLE

### 7.1 Database Technology
PostgreSQL hosted on Supabase.

### 7.2 Complete Schema Inventory (Current via Migrations)
**Core Tables:**
- `geographic_units`: Administrative boundaries (LGD codes).
- `citizen_submissions`: Raw reports from citizens.
- `submission_media`: Photos/voice notes attached to submissions.
- `theme_clusters`: Grouped submissions representing a single real-world issue.
- `development_proposals`: Staff-facing entities generated from clusters.
- `priority_scores`: Computed scores for proposals.
- `evidence_records`: External dataset context.
- `human_overrides`: Audit log of staff manually changing priority scores.

*(Note: Legacy tables like `complaints`, `wards`, `escalations` are frozen/deprecated per migration 0010).*

---

## PHASE 8 — AUTHENTICATION, AUTHORIZATION AND SECURITY

### 8.1 Authentication
Handled via Supabase Auth. Triggers automatically sync `auth.users` to `public.users` on signup.

### 8.2 Authorization
Route protection in `App.jsx` via `<ProtectedRoute>`, `<StaffRoute>`, and `<CityHeadRoute>`. Database protection via Row Level Security (RLS). 

### 8.4 RLS Audit
- `citizen_submissions`: Citizens can INSERT/SELECT own.
- `development_proposals`: Readable by staff roles.
- `human_overrides`: Insertable by `mp_staff`.

---

## PHASE 9 — COMPLETE SYSTEM ARCHITECTURE

### 9.3 System Context
```mermaid
flowchart TB
  User -->|React UI| Frontend
  Frontend -->|REST/WS| SupabaseDB[(Supabase Postgres)]
  Frontend -->|Uploads| SupabaseStorage[Supabase Storage]
  SupabaseDB -->|Webhooks/Triggers| EdgeFunctions[AI Pipeline]
  EdgeFunctions -->|API| Gemini[Google Gemini]
```

---

## PHASE 10 — COMPLETE FILE AND DIRECTORY STRUCTURE

### 10.1 Repository Tree
- `/public/`: Static assets.
- `/scripts/`: Seeding and verification scripts.
- `/src/`: React frontend source code.
  - `/components/`, `/contexts/`, `/hooks/`, `/modules/`, `/pages/`
- `/supabase/`: Backend schema and edge functions.
  - `/migrations/`: SQL migrations defining the current schema.
  - `/functions/`: Deno edge functions for the AI pipeline.

---

## PHASE 13 — ENVIRONMENT AND CONFIGURATION

### 13.1 Environment Variables
- `VITE_SUPABASE_URL`: (Client/Server) Project URL.
- `VITE_SUPABASE_ANON_KEY`: (Client) Public API key.
- `GEMINI_API_KEY`: (Server Secret) Used in Edge Functions.
- `VITE_MAPTILER_KEY`: (Client) Map basemaps.

---

## PHASE 14 — BUILD, DEPLOYMENT AND OPERATIONS

### 14.1 Local Development
1. `npm install`
2. `node scripts/run-migrations.mjs <db_password>`
3. `npm run seed:users`
4. `npm run dev`

### 14.4 Database Deployment
Managed via Supabase CLI and SQL scripts in `supabase/migrations/`.

---

## PHASE 21 — FINAL PROJECT VERDICT
Nagar Rakshak successfully transitioned from a basic civic ticketing system to an intelligent proposal generation engine. The architecture leverages modern serverless paradigms (Supabase Edge Functions) and AI (Gemini) to automate heavy lifting, while maintaining strict auditability through Row Level Security and human-in-the-loop override logging.

---
**Evidence Index:**
- AI Pipeline: `supabase/functions/*`
- Database Schema: `supabase/migrations/0002` to `0014`
- Role Guards: `src/App.jsx`
- Frontend Stack: `package.json`
