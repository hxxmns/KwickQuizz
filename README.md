# KwickQuizz

A web app for self-paced quiz rooms. Create a quiz, share the room link, and players can take it whenever they like. Each room keeps its own leaderboard.

## Features

- Rooms with a 6-character code and a shareable link
- Four question types: multiple choice, true/false, modified true/false, and identification
- Import questions from a text-based PDF, then review and edit them
- Time limit per question, with more points for faster correct answers
- Quiz progress is saved in the browser, so a reload or exit does not lose it
- Live leaderboard that shows how many items each player has answered, even before they finish
- Player nickname and a customizable character
- Light and dark mode, with optional sounds

## Built with

- Node.js and Express
- HTML, CSS, and JavaScript in a single page
- pdf.js for reading PDF files
- Cloudflare Workers and D1 for hosting (a JSON file when run locally)

## Getting started

You need Node.js 18 or newer.

```bash
git clone https://github.com/USERNAME/quizverse.git
cd quizverse
npm install
npm start
```

Then open http://localhost:3000.

## How to use

1. Open **Create**, enter a title, and add your questions or import a PDF.
2. Select **Create room** and copy the link.
3. Send the link to your players. They can also enter the code under **Join**.

## PDF format

Put a section title before each group of questions.

```
Multiple Choice
1. What is the capital of France?
A. Berlin
B. Paris
C. Rome
Answer: B

True or False
2. The sun is a star.
Answer: True

Modified True or False
3. The capital of France is Berlin.
Answer: False
Correct word: Paris

Identification
4. Largest planet in our solar system?
Answer: Jupiter
```

Separate multiple accepted answers with `|`. An answer key at the end of the file also works. Scanned or image-only PDFs cannot be read.

## Scoring

A correct answer earns 500 points plus a speed bonus of up to 500. The leaderboard ranks players by points, then by percentage of correct answers, and shows each player's best attempt. A second board shows everyone's first attempt. Players are identified by their guest code or account, not their nickname, so renaming never splits a player in two.

## Guests and accounts

Playing as a guest needs nothing. A random code in the browser identifies the player, and progress is saved in that browser. Changing the nickname or hero keeps the same player, and every leaderboard and room shows the new name.

Players can also sign up with a username and password, or with Google. An account keeps scores, joined rooms and host access on any device. Guest scores are added to the account when a guest signs in. Sign-up opens the Terms and Conditions in a panel that must be read to the end before accepting (`termsBody()` in `public/index.html`). Everything else lives under Settings.

### Turning on Google sign-in

1. In Google Cloud Console, create an OAuth client ID of type Web application and add your site's address under Authorized JavaScript origins.
2. Put the client ID in `GOOGLE_CLIENT_ID` in `wrangler.jsonc` (or set it as an environment variable when running `server.js`).

If it is empty, the Google button is hidden and everything else works.

## Saved progress

Quiz progress is stored in the player's browser. It does not carry over to another device, and clearing site data removes it for guests. Accounts keep their scores, rooms and host keys on the server. The question timer pauses while the player is away.

## Project structure

```
quizverse/
├── public/
│   └── index.html    Front end
├── server.js         Local server
├── worker.js         Cloudflare server
├── wrangler.jsonc    Cloudflare settings
├── package.json
└── package-lock.json
```

## Deployment

The app runs on Cloudflare Workers with a D1 database.

1. Create a D1 database named `quizverse` and put its ID in `wrangler.jsonc`.
2. In Cloudflare, create a Worker from this GitHub repository.
3. Use `npx wrangler deploy` as the deploy command.

Each push to `main` then deploys automatically. `server.js` is used for running locally and `worker.js` is used on Cloudflare.
