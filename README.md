# QuizVerse

Async Kahoot-style quiz rooms: create a room, share the link, anyone plays anytime, scores + points go on a per-room leaderboard.

## Run locally
    npm install
    npm start        # http://localhost:3000

## Deploy online
Needs a Node host with a persistent disk (Render, Railway, Fly.io, a VPS). Vercel/Netlify will NOT work: scores are saved to data.json and serverless filesystems are wiped.
- Build: `npm install`   Start: `npm start`
- Set env `DATA_DIR` to your mounted disk path (e.g. /var/data) so scores survive redeploys.

## Scoring
Per correct answer: 500 + up to 500 speed bonus (max 1000). Leaderboard ranks by total points, then quiz score (% correct). Best attempt per nickname is shown; all attempts are recorded in data.json.
