# GitLab Team Watch

A small Node.js script that watches your team's GitLab activity and posts new events to a Discord channel. It also sends a daily list of merge requests waiting for your review.

No dependencies. Needs Node.js 18 or newer.

## What it does

- Polls GitLab for pushes, merge requests, comments and issues from your team
- Posts each new event to Discord, with links to the MR, issue, commit or comment
- Stays quiet on the first run so you are not flooded with old events
- Once a day posts the merge requests that wait on your review: open, not a draft, no approvals and no activity for a while
- Keeps retrying if GitLab is out of reach, for example when you are off the VPN

## Setup

```bash
cp .env.example .env
node gitlab-watch.js
```

Fill in `.env` first:

| Variable | Required | What it is |
| --- | --- | --- |
| `GITLAB_URL` | yes | Your GitLab address |
| `GITLAB_TOKEN` | yes | Personal access token with the `read_api` scope |
| `GITLAB_GROUP` or `GITLAB_USERS` | one of them | A group to watch, or a comma separated list of usernames |
| `DISCORD_WEBHOOK_URL` | yes | Webhook of the Discord channel to post to |
| `POLL_INTERVAL` | no | Seconds between checks, default 30 |
| `FETCH_CONCURRENCY` | no | How many members to fetch at once, default 8 |
| `MR_DIGEST_TIME` | no | Time for the daily review list, default `09:30`, `off` to turn it off |
| `MR_STALE_HOURS` | no | Hours without activity before an MR counts as waiting, default 24 |
| `MR_REVIEWER` | no | Whose review queue to check, default is the token owner, `any` for the whole team |
| `MR_EXCLUDE_PROJECTS` | no | Projects to leave out of the daily list |

## Useful commands

```bash
node gitlab-watch.js --digest-now   # post the review list now and exit
node check-discord.js "hello"       # test the Discord webhook
```

## Run in the background

To start it on login on macOS with `launchd`, see [deploy/README.md](deploy/README.md). It only checks GitLab while the machine is awake.

## Notes

- You only see what your token can see.
- It collects your teammates' activity, so it is fair to let them know it exists.
