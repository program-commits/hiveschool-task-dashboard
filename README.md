# Company task dashboard

A shared task tracker for the HiveSchool team. Each person signs in, gets their own dashboard, allocates tasks to anyone with an owner, department, deadline and optional repeat schedule, plans hours against their own tasks, and tracks monthly on-time rates.

Live page: https://claude.ai/artifact/MDLBHWqD31x1RmfcifruAf

## What is in this repository

| File | Purpose |
|---|---|
| `index.html` | The whole app: layout, styles and script in one file. |

## How it runs

The page is published as a Claude artifact. It relies on the claude.ai artifact runtime for three things:

- **Sign-in** (`user` capability): each person's Claude account is linked to a team member name, stored in the `members` collection.
- **Shared data** (`db` capability): tasks live in the `tasks` collection, one document per task.
- **Slack alerts** (`mcp` capability): when a task is allocated, the page sends the owner a direct message through the allocator's own Slack connector.

Opened anywhere else, the page falls back to saving tasks in the browser only, with a "Viewing as" picker instead of sign-in.

## Updating the live page

Edit `index.html`, then republish it to the same artifact from Claude. The capability declaration (db rules, user profile scope, Slack tool) is stored on the artifact, not in this file.

## Team and departments

People, roles, Slack user IDs and department membership are set at the top of the script in `index.html` (`PEOPLE` and `DM`). Utkarsh and Jahnvi have no Slack ID yet.

## Team tasks and people

- Pick several owners in the Allocate dialog (or "All team" + Select all) to make a team task. Each person gets their own copy, linked by a shared `group` id, so completion and the scorecard stay per person. Editing applies to every copy; unticking someone deletes their copy.
- The page owner can add, edit, remove and restore people on the "Team and logins" page. The list lives in the shared doc `config/team` (writable by the owner only); without it the built-in defaults are used. Removed people keep their past tasks.

## Planning time

"Plan time" opens a week view. Drag to block a slot (or click for one hour), add as many slots on as many days as a task needs, or type them in. Each viewer's own Google Calendar connector (if connected on claude.ai) shows their meetings in the view, and can optionally add the planned slots to their Google Calendar. Meetings are only shown in the viewer's browser and are never saved to the shared data. Slots are stored on the task as `slots: [{d, s, e, ev?}]`, and `plan` keeps the hours per day.
