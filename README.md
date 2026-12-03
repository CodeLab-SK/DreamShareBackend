# DreamShare backend

Deploy this folder as its own Vercel project. Add `MONGODB_URI` in Vercel Project Settings → Environment Variables. A template is in `.env.example`; keep the actual connection string private. `MONGODB_DB` is optional and defaults to `dreamshare`.

Files are stored in MongoDB GridFS. Local shares expire after 24 hours; global code shares expire after 10 minutes and can be removed early from the website or mobile app. Vercel's writable filesystem is not used. The local share list is a shared board for all clients connected to this backend, so devices behind NAT or on separate networks can see the same uploads. Vercel Functions have request and response payload limits; this implementation caps each combined upload at 4 MB. For larger files, use direct object storage uploads or a host without serverless payload caps.

For local development, fill in `.env`, run `npm install` in this folder, then run `npm run dev` from the project root (or `npm start` here). The local backend serves the frontend on port 4000.
