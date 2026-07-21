# Useful commands

Background service label: `com.abulkosim.gitlab-team-watch`

```bash
# Watch the log
tail -f ~/Library/Logs/gitlab-team-watch.log

# Restart after editing .env
launchctl kickstart -k gui/$(id -u)/com.abulkosim.gitlab-team-watch

# Stop it (won't auto-start again until you load it or re-login)
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.abulkosim.gitlab-team-watch.plist

# Start it again
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.abulkosim.gitlab-team-watch.plist

# Check if it's running
launchctl print gui/$(id -u)/com.abulkosim.gitlab-team-watch | grep -E 'state|pid|last exit'

# Post the review digest right now (one-off, safe alongside the service)
node gitlab-watch.js --digest-now
```
