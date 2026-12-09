# Runbook: operating the service until the end of the judging period

For a team member at 2 a.m. Every step is a command or a click. The service is described in [architecture.md](architecture.md), the setup in [deploy.md](deploy.md), the settings in the [README](../README.md#configuration).

The production address is the `PUBLIC_BASE_URL` constant at the top of [`.github/workflows/uptime.yml`](../.github/workflows/uptime.yml). The commands below read it into `BASE_URL`:

```bash
BASE_URL=$(sed -n 's/^ *PUBLIC_BASE_URL: "\(.*\)"/\1/p' .github/workflows/uptime.yml)
```

> **During the judging freeze (2027-01-25 17:00 PT until the winners are announced on 2027-02-19)**
>
> - **Allowed:** watch, read logs, restart the same deployment, look at balances and quotas, write to the providers.
> - **Not allowed:** deploy new code, merge to `main`, change a prompt, a character or any file of the repository.
> - **A variable change changes how the running service behaves**, and Railway applies it by deploying. It is a team decision. Only these emergency levers are meant for it, each described below: `TWILIO_SIGNATURE_MODE=report` after a host change, and **lowering** a limit to protect the credit.
> - **Never, in any case:** add a payment method or top up anywhere (Twilio, Railway, the model provider, GitHub), upgrade a plan, create accounts, buy numbers. If a step seems to need money, stop and ask the team. That is a decision, not a fix.
> - Judges call between 2027-02-04 and 2027-02-16. Judging calls are the reason to keep the service running, not to change it.

How a check was confirmed: each command or click path has the documentation page next to it. Where a step could not be confirmed in the documentation it says **not verified**. Commands that need a login are for a person to run.

## Contents

1. [Is it up?](#1-is-it-up)
2. [Restart, read logs, what the log events mean](#2-restart-read-logs-what-the-log-events-mean)
3. [The Twilio balance and what happens when it runs out](#3-the-twilio-balance-and-what-happens-when-it-runs-out)
4. [The model provider's quota](#4-the-model-providers-quota)
5. [Adjust limits without a code change](#5-adjust-limits-without-a-code-change)
6. [The phone number is blocked or the account is suspended](#6-the-phone-number-is-blocked-or-the-account-is-suspended)
7. [The host's free monthly allowance is used up](#7-the-hosts-free-monthly-allowance-is-used-up)
8. [Calls are rejected with 403 after a host or domain change](#8-calls-are-rejected-with-403-after-a-host-or-domain-change)
9. [The memory database does not answer](#9-the-memory-database-does-not-answer)
10. [Before the submission: the preflight](#10-before-the-submission-the-preflight)

One-time setup of the Railway CLI on your computer, for the commands below ([CLI reference](https://docs.railway.com/cli)):

```bash
railway login      # https://docs.railway.com/cli/login, with the team's existing account. Never sign up for a new one.
railway link       # https://docs.railway.com/cli/link, choose the project, the production environment and the service
railway status     # https://docs.railway.com/cli/status, shows the linked project and the deployment status
```

If you do not want the CLI, every step below also has a dashboard path.

## 1. Is it up?

**By hand:**

```bash
curl -sS -m 90 "$BASE_URL/health"
```

Healthy is `{"status":"ok","uptimeSeconds":123}` and nothing else. A small `uptimeSeconds` means the service started recently, and then the in-memory call counters were reset too (see [section 5](#5-adjust-limits-without-a-code-change)). The free plan lets a service sleep when idle, so the first answer can take a while; `-m 90` waits up to 90 seconds ([free plan](https://docs.railway.com/pricing/free-plan)).

The same check as the workflow runs it (two attempts, one minute apart, exit code 0 or 1):

```bash
node scripts/uptime-check.js "$BASE_URL"
```

**The uptime workflow** ([`uptime.yml`](../.github/workflows/uptime.yml)) is scheduled to run this check every hour at minute 17. Two failed attempts in a row inside one run make the run red, and GitHub sends the e-mail for a failed run. Who gets it, [per GitHub](https://docs.github.com/en/actions/monitoring-and-troubleshooting-workflows/monitoring-workflows/notifications-for-workflow-runs): scheduled workflows notify the user who initially created the workflow, or the user who last changed the `schedule` line, or the user who last re-enabled the workflow. That person needs Actions notifications switched on (GitHub also offers "failed workflows only"). Look at the runs under the repository's **Actions** tab, workflow **Uptime**.

**Do not count on the schedule.** In this repository GitHub has skipped almost every scheduled run so far: between 8 December 2026, 19:40 UTC and 9 December, 09:35 UTC the keepalive workflow (due every ten minutes, about 84 times) ran once, and the uptime workflow (due every hour, about ten times) never ran, also after it was disabled and enabled again at 08:21 UTC. Started by hand, both run normally. GitHub's documentation only says that scheduled runs "can be delayed during periods of high loads" and that "some queued jobs may be dropped" ([GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)); it does not explain a gap this large. So the check that counts is the one a person starts: **Actions → Uptime → Run workflow**, once a week until the judging period and once a day during it (4 to 16 February 2027). To see whether the schedule has started working, list the scheduled runs:

```bash
gh api "repos/<owner>/<repo>/actions/runs?event=schedule&per_page=10" --jq '.workflow_runs[] | "\(.name) \(.created_at) \(.conclusion)"'
```

To see that the alarm works, open **Actions → Uptime → Run workflow**, enter a wrong address such as `https://invalid.invalid` in `base_url`, and run it: after about a minute the run is red and an e-mail follows. The same from the command line is `node scripts/uptime-check.js https://invalid.invalid`, which exits with 1.

**The keepalive workflow** ([`keepalive.yml`](../.github/workflows/keepalive.yml)) requests `/health` every ten minutes. Each request wakes a sleeping service, and the workflow turns red when the service stays away, but the e-mail alarm is the uptime workflow. An answered request is outbound traffic, so it does keep a service awake for a while: on Railway's free plan a service sleeps after 5 to 10 minutes without outbound traffic, and per the serverless page "anything your service sends in response to [inbound requests] is [measured], so traffic that reaches your service will keep it awake" ([free plan](https://docs.railway.com/pricing/free-plan), [serverless](https://docs.railway.com/deployments/serverless); Railway's own documentation is the only source). But this workflow cannot be relied on to do it: it asks every ten minutes, which is longer than the sleep time, GitHub allows five minutes at the shortest, and GitHub can delay or drop scheduled runs. For a service that must stay awake, use the timer inside the service, `KEEP_AWAKE_SECONDS` ([deploy.md](deploy.md#keeping-a-free-instance-awake)). The first request to a sleeping service takes longer and may get a `502`; for a call that is what the number's fallback URL is for ([deploy.md](deploy.md#fallback-url-for-the-phone-number)). GitHub can delay scheduled runs at busy times, especially at the start of an hour ([GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)). Scheduled workflows of a public repository are switched off after 60 days without repository activity; if the Actions tab shows them as disabled, enable them there again.

If `/health` does not answer: first look at the status pages of the providers ([Railway](https://status.railway.com), [GitHub](https://www.githubstatus.com), [Twilio](https://status.twilio.com)), then restart ([section 2](#2-restart-read-logs-what-the-log-events-mean)). A free instance that went to sleep wakes up on the next request, so a request alone can be enough.

## 2. Restart, read logs, what the log events mean

### Restart the same deployment

This restarts the process of the existing deployment without a build and without new code ([restart](https://docs.railway.com/cli/restart)):

```bash
railway restart --yes
```

Dashboard: open the service, **Deployments**, the menu of the active deployment, **Restart** ([deployments reference](https://docs.railway.com/deployments/reference)).

On `SIGTERM` the server refuses new calls, waits for running calls up to 15 seconds, tells the rest in one sentence that the line is restarting and exits (see [deploy.md](deploy.md)). **A restart resets every call counter** (per caller, per day, total), because they live in memory. That also resets the budget the limits protect. Restart when the service is stuck, not to get more calls out of the credit.

`railway redeploy` also exists ([redeploy](https://docs.railway.com/cli/redeploy)). It creates a new deployment from the same source. Prefer `restart`. Do not use `railway up`, which uploads and deploys code.

### Read logs

The service writes one JSON object per line to standard output. Free plan logs are kept for **3 days** ([log retention](https://docs.railway.com/observability/logs)), so read them early.

```bash
railway logs --lines 200                          # the last 200 lines, https://docs.railway.com/cli/logs
railway logs --since 1h                           # the last hour
railway logs --since 1h --filter '"limit_hit"'    # only lines that contain this text
railway logs --since 1h --filter '"signature_check"'
railway logs --lines 50 --filter '@level:error'   # see the note below
```

Dashboard: open the service, **Deployments**, **View logs** in the deployment's menu, and type a text into the log filter ([filter syntax](https://docs.railway.com/observability/logs)).

The text filter is the documented way. Railway's `@level:` filter works on logs in its structured format, which has a `message` field; our lines have `event` instead of `message`, so whether `@level:error` finds our `"level":"error"` lines is **not verified**. Use the text filter, for example `'"level":"error"'`, if it does not.

No log line contains what a caller or a character said, or a phone number. Callers appear only as `caller`, a keyed hash, and calls as `callId`, the last six characters of the call SID.

### The events that matter in an incident

Only events that exist in the code. The field to look at is in the second column.

| Event | Look at | Meaning |
|---|---|---|
| `config_error` | `reason` | The service did not start: a setting is wrong (a malformed value, a missing token for `enforce`, a removed variable). The `reason` names the variable. The process exits, so the host keeps restarting it. Fix the variable ([section 5](#5-adjust-limits-without-a-code-change)). Written by `src/server.js` to standard error. |
| `config_warning` | `reason` | Started, but something is off. **Urgent:** a `reason` that says `TWILIO_AUTH_TOKEN is not set on a public deployment` means every call is rejected (callers hear a busy signal): set `TWILIO_AUTH_TOKEN`, or `TWILIO_SIGNATURE_MODE=off` only if unsigned calls are meant. The rest are not urgent for a running service: no `TWILIO_AUTH_TOKEN` without a public host, so signatures are not checked; no `CALLER_HASH_SECRET`, so caller keys change on every restart; no database, so the memory of returning callers is lost on restart; or `KEEP_AWAKE_SECONDS` is set but the public host is not known, so the keep-awake timer is off. |
| `server_started` | `signatureMode`, `model` | The service came up. `signatureMode` must read `enforce`. A line you did not expect means a restart happened. |
| `shutdown_started` | `reason` | A `SIGTERM` came in (restart or redeploy). New calls are refused; running calls get up to 15 seconds, then hear one sentence and are handed back to Twilio, if the host waits that long ([deploy.md](deploy.md#railway-free-plan-what-the-team-runs), `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`). |
| `signature_check` | `route`, `outcome`, `signatureMode`, `variant` | `outcome":"valid"` for every Twilio request. `"mismatch"` on `/twiml` with mode `enforce` means Twilio's calls are refused with 403: [section 8](#8-calls-are-rejected-with-403-after-a-host-or-domain-change). A mismatch alone, with no calls missing, is someone else knocking. `suppressed` counts mismatches left out since the last line. |
| `limit_hit` | `limit`, `action`, `minutesToday`, `minutesTotal`, `concurrent` | A call was over a limit. `limit` is `concurrent_calls`, `calls_per_caller_per_day`, `call_minutes_per_day` or `total_call_minutes`. `action` is `say` (the caller heard one sentence, billed one minute) or `reject` (not answered, not billed). |
| `call_rejected` | `callId`, `reason`, `suppressed` | A WebSocket sent a `setup` for a call that `/twiml` did not admit, that is already connected, or whose minute to connect is over (`reason` `not admitted`). Or it sent no `setup` within ten seconds (`reason` `no_setup`, `callId` `unknown`). No session was started; the socket was closed with code 1008. A message over 64 KiB closes the socket with 1009 without a log line. A single line next to a real call can be a late or doubled connection. At most one line a minute is written; `suppressed` counts the refusals left out since the last line. A high count is someone talking to `/ws` directly: it costs nothing, check that `signatureMode` is `enforce`. |
| `call_limit` | `callId`, `limit` | A call used up `MAX_MODEL_REQUESTS_PER_CALL` (`limit` is `model_requests`). The supervisor said one fixed line and the call was ended; no further model request was made. The call's outcome in the shift report and in `call_ended` reads `hung_up`. A single line is a caller who talks a lot or talks over the replies; many lines mean someone is hammering `/ws` or the value is too low. |
| `call_ended` | `outcome`, `durationSeconds`, `minutes`, `minutesToday`, `minutesTotal`, `p50Ms`, `p95Ms` | One line per call, with the billed minutes and the running counters. `outcome` `never_connected` means the call was admitted but its WebSocket never opened: check `/ws` and the signature. `restart` means the server shut down during the call. `p50Ms` and `p95Ms` are the time to the first spoken word. |
| `turn_completed` | `latencyMs` | The time from the end of the caller's words to the first token for one reply. |
| `keep_awake_failed` | `error`, `failures` | Only with `KEEP_AWAKE_SECONDS`: the service's request to its own `/health` failed. `error` is an error name or `status 502`, `failures` the number since the last line; at most one line an hour. One line now and then is harmless. Lines every hour mean the public address does not reach the service: check `PUBLIC_HOST` and [section 1](#1-is-it-up). |
| `model_fallback` | `reason` | The first model provider failed before the first spoken word and the fallback was tried. `reason` is for example `status 429` (rate limit) or `status 503`. See [section 4](#4-the-model-providers-quota). |
| `error` | `where`, `error` | A failure. `where` is `model_request` (the model failed; the character says a fixed error line), `memory` (the memory database failed or was too slow; the call went on without memory, see [section 9](#9-the-memory-database-does-not-answer)), `relay` (handling one WebSocket message failed; that one call was ended, the others went on), `turn`, `call_flow`, `tool`, `startup` or `shutdown`. `error` is the type and status, for example `ModelProviderError, status 429, provider primary`. Never a message. |
| `message_ignored` | `reason` | A WebSocket message that is not valid or not known, for example a prompt without text or a second `setup`. A few are harmless; many are not Twilio. |
| `call_started` | `callId`, `caller` | A call's WebSocket sent its `setup` message: the call is connected. |

## 3. The Twilio balance and what happens when it runs out

The phone side runs on Twilio's promotional credit. Calls are billed per started minute. The limits in [section 5](#5-adjust-limits-without-a-code-change) exist so that the credit lasts.

**Look at the balance.** The Console path for the balance is **not verified**. The API shows it: the Account resource lists the balance resource at `/2010-04-01/Accounts/{AccountSid}/Balance.json` ([Account resource](https://www.twilio.com/docs/iam/api/account)). The page that describes the Balance resource and its fields could not be found in the documentation, so the format of the answer is **not verified**. A person with the account's credentials runs, on their own computer:

```bash
curl -sS -u "$TWILIO_ACCOUNT_SID:$TWILIO_AUTH_TOKEN" \
  "https://api.twilio.com/2010-04-01/Accounts/$TWILIO_ACCOUNT_SID/Balance.json"
```

(`-u` sends the Account SID and auth token as HTTP basic authentication. Do not paste the token into a chat or a file; the repository is public.) The Console's usage pages also show spending; where exactly is not verified.

**What happens when the credit runs out:** Twilio stops completing calls. The service itself stays up and `/health` stays `ok`, so the uptime workflow does **not** notice. Symptoms: callers hear an error message or silence, and no new `call_started` lines appear although callers try. The `call_ended` lines show `minutesTotal`, which is what this service counted since it started (a restart resets it), so it is a rough meter, not the balance.

**What the team does:** nothing in the service. The team does **not** top up: adding credit is a payment and needs the team's decision, and no step in this runbook suggests adding a payment method. Options for the team to decide: tell the organisers and judges (the demo video and the repository still work), run the characters without a phone with `npm run chat` or `npm run sim` ([README](../README.md#try-it-without-a-phone)) to show them, or ask Twilio support whether more promotional credit is possible (not verified that it is).

## 4. The model provider's quota

The default model is a free tier of the Gemini API through `src/llm/`. Free-tier limits are per project, not per API key, and have three kinds: requests per minute, tokens per minute and requests per day. The daily quota resets at midnight Pacific time ([rate limits](https://ai.google.dev/gemini-api/docs/rate-limits)). The numbers for the model in use are shown for the signed-in owner of the project in Google AI Studio: [aistudio.google.com/rate-limit](https://aistudio.google.com/rate-limit) (needs a login; a person does this). The numbers change, so they are not copied here.

**The evaluation and the service share this quota.** The live evaluation ([`eval.yml`](../.github/workflows/eval.yml), `npm run eval -- --live`) uses the same key and therefore the same project quota as the deployed service. One run sends about eighty requests; the team's working figure for the free tier is 15 a minute and 500 a day for the whole project (LEG-3). Google's [rate-limits page](https://ai.google.dev/gemini-api/docs/rate-limits) (read on 2026-12-09) gives no free-tier numbers: it says the limits "depend on a variety of factors (such as your usage tier)" and are shown in AI Studio, and it confirms only that requests per day reset at midnight Pacific time. So 15 and 500 are not confirmed by the official page; check them in AI Studio (a person does this) and change `DEFAULT_DAILY_LIMIT` in [`eval/quota.js`](../eval/quota.js) or set `EVAL_DAILY_LIMIT` if they differ. To keep requests for real calls:

- The live evaluation runs only by hand, on a pull request with the label `eval`, and for pushes that change `src/characters/**` or `src/scenarios/**`. Everything else is covered by the replay evaluation in `npm test`, which uses no quota.
- Every report names how many requests the evaluation has sent today (Pacific time) and warns from 60 percent (300 requests). At that point do not start another live run unless it is needed. The count is a lower bound: cancelled runs and the service's own calls are not in it.
- When the provider only answers 429, the run stops after about a minute and a half with "quota exhausted, not evaluated". That check ends green with a notice, not red, because the quota is not the pull request's fault. Run it again after midnight Pacific time.
- **During the judging period (2027-02-04 to 2027-02-16) no live evaluation runs**, so that every request of the key is left for the judges' calls. Do not start it by hand, and do not put the label `eval` on a pull request. (After the submission deadline `main` is frozen anyway.)

**What a rate limit looks like in our logs:**

- The provider answers `429`. With a fallback configured (`LLM_FALLBACK_BASE_URL` set), one line `{"event":"model_fallback","reason":"status 429"}` appears, and the same request goes to the fallback. This happens only while no word of the reply has been spoken; after the first word the first provider stays in charge ([README, Model provider](../README.md#model-provider)).
- Without a fallback, or when the fallback fails as well: `{"event":"error","where":"model_request","error":"ModelProviderError, status 429, provider primary"}`. The caller hears the character's fixed error line instead of a reply.
- `limit_hit` is something else: our own limits, not the provider's.

**Check whether a fallback is configured** (names only, never values):

```bash
railway variable list --kv | cut -d= -f1 | grep -E '^LLM_'
```

([variable](https://docs.railway.com/cli/variable).) `LLM_FALLBACK_BASE_URL` in the list means a fallback exists. If a variable is **sealed**, the CLI does not return it ([variables](https://docs.railway.com/variables)); look in the dashboard's **Variables** tab.

**What the team can do:** wait for the minute, or for midnight Pacific time for the daily quota. Lower `MAX_CONCURRENT_CALLS` to spread the load ([section 5](#5-adjust-limits-without-a-code-change)). Configuring a fallback or changing the model is a team decision (a second free key has to be created by a person, without a payment method). **Never switch the model project to a paid tier or enable billing there.**

## 5. Adjust limits without a code change

The limits are environment variables of the service. Names and defaults are from `src/settings.js`:

| Variable | Default | Controls |
|---|---|---|
| `MAX_CALL_SECONDS` | `240` | The longest call. Fifteen seconds before the end the supervisor says a closing line. |
| `MAX_CONCURRENT_CALLS` | `2` | Calls at the same time. |
| `MAX_MODEL_REQUESTS_PER_CALL` | `40` | Model requests one call may make, aborted ones included. At the limit the call speaks one fixed line and ends (`call_limit` line). |
| `MAX_CALLS_PER_CALLER_PER_DAY` | `4` | Calls per caller and UTC day. Numbers in `TEAM_TEST_NUMBERS` are exempt from this one only. |
| `MAX_CALL_MINUTES_PER_DAY` | `20` | Billed minutes of all calls together per UTC day. |
| `TOTAL_CALL_MINUTES_BUDGET` | `200` | Billed minutes since the service started. `0` switches this limit **off**. |

A value that is empty, not a number or not above zero falls back to the default for the first four and for `MAX_MODEL_REQUESTS_PER_CALL` (`0` does not switch them off). The counters are in memory and a restart resets them.

**Lowering a limit** protects the credit and is an emergency lever. **Raising a limit spends credit** and is a team decision.

**Change a variable on the host.** Dashboard: open the service, **Variables**, edit the value. Adding, changing or removing a variable creates staged changes that must be reviewed and deployed to apply them ([variables](https://docs.railway.com/variables)): click **Deploy**. CLI ([variable](https://docs.railway.com/cli/variable)):

```bash
railway variable set MAX_CALL_MINUTES_PER_DAY=10
```

This triggers a deploy; `--skip-deploys` is the documented option that skips it. **The service restarts**, and the restart resets all call counters. Whether Railway builds the new deployment from the latest commit of `main` or reuses the image is **not verified**; `main` does not change during the freeze, so the code is the same either way. After the restart check `/health` and `server_started` in the logs.

If the service does not start after a change, `config_error` names the variable. Set it back to the value it had.

## 6. The phone number is blocked or the account is suspended

**Symptoms.** Calls do not reach the service at all: no `call_started` and no `signature_check` lines for `/twiml`, while `/health` is `ok`; callers hear a Twilio error message. The uptime workflow stays green.

First rule out the service itself: callers who hear a busy signal while `/health` is `ok` and no `call_started` line appears can mean the service rejects every call because `TWILIO_AUTH_TOKEN` is missing on the public deployment. The `config_warning` line at startup says so ([section 4 table](#the-events-that-matter-in-an-incident)).

**Check, in this order:**

1. The provider's status page: [status.twilio.com](https://status.twilio.com).
2. That the service answers: section 1. If it does, the problem is on the Twilio side or the caller's carrier.
3. The Twilio Console, signed in by a person of the team: the account status, any notice or e-mail from Twilio about the account or the number, and the debugger and error logs for the failed calls. The exact Console menu paths are **not verified**.
4. That the number's voice webhook still points at the production address (`$BASE_URL/twiml`, HTTP POST), as set up in [deploy.md](deploy.md).

**Whom to write.** Twilio's support through the Console's help area (not verified where), with the account's SID (not the token) and the number. For the hackathon, the organisers: use the contact on the [Devpost page](https://twilio.devpost.com/) (not verified which address). Say that the project is a hackathon entry on promotional credit and ask what is needed to lift the block. Do not create another account or buy a number to get around a block.

**Fallback while it lasts.** The characters work without a phone: `npm run chat` and the call simulator `npm run sim` ([README](../README.md#try-it-without-a-phone)); show them and the demo video to the judges. Tell the organisers about it.

## 7. The host's free monthly allowance is used up

On Railway's free plan the $5 of monthly usage covers CPU, memory and network; when it is used up the services **stop until the next billing cycle** instead of being billed, and volumes are kept ([free plan](https://docs.railway.com/pricing/free-plan)). The allowance does not roll over. A stopped service does not answer `/health`, so the uptime workflow goes red.

**See it.**

- Dashboard: the workspace settings **Usage** page shows the current usage, the estimate for the period and the billing period ([project usage](https://docs.railway.com/projects/project-usage)).
- CLI: `railway usage` for the workspace summary ([usage](https://docs.railway.com/cli/usage)). Use only the reading commands. Do not run `railway usage limit set`.

Free services also sleep when idle and then use no compute ([free plan](https://docs.railway.com/pricing/free-plan)). Per that page, sleep is triggered by outbound inactivity, so a service that keeps answering requests stays awake. Staying awake has a price: memory is billed by the minute while a service is awake, and the page's example is that $5 covers about 500 MB of RAM around the clock. A service that is kept awake therefore uses the allowance faster than one that sleeps between calls, and a used-up allowance stops the service, which is worse than sleeping. If the allowance runs short, switch `KEEP_AWAKE_SECONDS` off ([deploy.md](deploy.md#keeping-a-free-instance-awake)); the fallback URL on the number then covers a call that finds the service asleep.

**What the team can decide.**

- Wait for the next cycle. Check the date on the **Usage** page. Then look at `/health`; if the service stays stopped, **Redeploy** from the deployment's menu brings it back ([deployments reference](https://docs.railway.com/deployments/reference)); whether that is needed after a new cycle is **not verified**.
- Spend less, if it is going to happen before the end of the judging period: lower `MAX_CALL_MINUTES_PER_DAY` ([section 5](#5-adjust-limits-without-a-code-change)).
- Tell the organisers and show the simulator and the demo video until the service is back.
- Not an option for this runbook: upgrading the plan. It costs money and needs the team's decision. Moving to another host needs a new account and is a change that the freeze does not allow.

## 8. Calls are rejected with 403 after a host or domain change

**Symptoms.** No calls get through. The logs show `signature_check` lines with `"route":"/twiml"`, `"outcome":"mismatch"`, `"variant":"none"` and the mode `enforce`. Twilio's own error logs show a `403` from the webhook. `/health` is `ok`.

**Cause.** The server rebuilds the URL Twilio signed from `PUBLIC_HOST`: `https://` plus that host plus the path. If the number's webhook URL (or the service's domain) changed and `PUBLIC_HOST` still names the old host, every signature fails. A changed `TWILIO_AUTH_TOKEN` at Twilio (for example after rotating it) fails them the same way ([README, Signature check](../README.md#signature-check)).

**Steps.**

1. Find the host in the webhook URL Twilio calls: the phone number's voice settings in the Twilio Console (exact path not verified). It is the host without `https://` and without a path, for example `voice.example.com`.
2. Compare with the variable. `PUBLIC_HOST` is not secret, so you may read it:
   ```bash
   railway variable list --kv | grep '^PUBLIC_HOST='
   ```
3. Set `PUBLIC_HOST` to the host of the webhook URL, without scheme and path, as in [section 5](#5-adjust-limits-without-a-code-change) (the service restarts):
   ```bash
   railway variable set PUBLIC_HOST=<host-of-the-webhook-url>
   ```
   A value with a scheme or a path stops the service at startup with `config_error`.
4. Check that `TWILIO_AUTH_TOKEN` in the service is the token that the Twilio account has now. Never print it.
5. Make a test call and look for `"outcome":"valid"` on `/twiml`.

**Emergency lever, if the cause cannot be found quickly:** `TWILIO_SIGNATURE_MODE=report` lets requests through and only logs the mismatch.

```bash
railway variable set TWILIO_SIGNATURE_MODE=report
```

Know what it costs: while `/twiml` is not enforced, anyone who finds the address can start calls, and each request counts against the call limits ([README, Signature check](../README.md#signature-check)). Lower the limits in section 5 while it is on, tell the team, and set it back to `enforce` as soon as the cause is fixed. If only the WebSocket handshake fails (`"route":"/ws"`), `TWILIO_SIGNATURE_WS_MODE=report` keeps `/twiml` enforced.

## 9. The memory database does not answer

The memory of returning callers is in a free Turso database (libSQL), see [What we store](../README.md#what-we-store). It is not needed for a call: every access gives up after one second and the call goes on as for a first-time caller.

**Symptoms.** Log lines `{"event":"error","where":"memory","action":"get_caller"}` (or `init`, `record_shift`, `forget_caller`), with `error` naming the type, for example `DbTimeoutError`. Returning callers are greeted like new ones. `/health` stays `ok`.

```bash
railway logs --since 1h --filter '"where":"memory"'
```

**Causes and what to do.** The Turso commands need the Turso CLI and a login with the account that owns the database (`turso auth login`, [CLI](https://docs.turso.tech/cli/introduction)); a person runs them.

- **A single line now and then:** the first query after a pause took longer than a second. Nothing to do.
- **Every access fails, the database was not used for a while:** the free plan archives databases after 10 days of inactivity ([group unarchive](https://docs.turso.tech/cli/group/unarchive)). The service queries the database once a day to prevent that; whether that is enough is **not verified**. To bring it back:
  ```bash
  turso group list                      # https://docs.turso.tech/cli/group/list
  turso group unarchive <group-name>    # https://docs.turso.tech/cli/group/unarchive
  ```
- **Every access fails with a quota error:** on the free plan a query beyond the monthly quota fails with `BLOCKED` instead of being billed ([usage and billing](https://docs.turso.tech/help/usage-and-billing)). `turso plan show` ([plan show](https://docs.turso.tech/cli/plan/show)) shows the usage. Wait for the next month. Do **not** run `turso plan upgrade`, `turso plan select` or `turso plan overages enable`: they cost money.
- **After a variable change:** `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` must both be set and belong together; a wrong pair stops the service at startup with `config_error`, a revoked token shows as the `memory` errors above. Whether the service runs without a database at all shows in the `config_warning` line at startup.

The service needs no restart after the database is back: the next access opens it again.

## 10. Before the submission: the preflight

`npm run preflight` checks the production deployment from outside and from the variables it runs with, one line per check, `PASS`, `FAIL` or `SKIP`, and exits non-zero if any check fails. Run it **before** the submission deadline, not during the freeze.

Run it with the production variables. Railway's `railway run <command>` runs a command on your computer with the service's variables injected ([run](https://docs.railway.com/cli/run)):

```bash
railway run npm run preflight
```

The address defaults to `PUBLIC_BASE_URL` in `uptime.yml`; `railway run node scripts/preflight-submission.js https://other-host` checks another one. Sealed variables are not provided by `railway run` ([variables](https://docs.railway.com/variables)); the check for a missing variable then fails, and the dashboard shows whether it is really missing.

| Check | PASS means |
|---|---|
| health | `/health` answers with `"status":"ok"` |
| unsigned /twiml is refused | A POST without a signature gets `403`. A `200` means the signature check is not enforced: set `TWILIO_SIGNATURE_MODE=enforce` |
| signed /twiml gives ConversationRelay | A correctly signed POST gets TwiML with `<ConversationRelay` and a `wss://` URL on the address's host. `SKIP` without `TWILIO_AUTH_TOKEN` in the environment |
| required variables | The model key (`LLM_API_KEY`, or `ANTHROPIC_API_KEY` for the `anthropic` provider), `TWILIO_AUTH_TOKEN`, `CALLER_HASH_SECRET` and `PUBLIC_HOST` are set. Names only, never values |
| PUBLIC_HOST matches the address | `PUBLIC_HOST` is the host of the address |
| limits | The five limits of [section 5](#5-adjust-limits-without-a-code-change) are on and inside sane bounds for the credit (the numbers are printed, they are not secrets) |
| signature mode | `/twiml` resolves to `enforce`; the mode of `/ws` is printed |

**What the signed request does to the limits.** It is one real admission in `src/app.js` (`/twiml`, which calls `limits.admit`). With no `From` number a `CallSid` alone would count for the shared `anonymous` caller, so the script sends a made-up `CallSid` and a clearly fake `From` text that is not a phone number; it gets its own caller key and touches nobody else's per-caller counter. The admission:

- counts one call for that fake caller today (`src/limits.js`, `calls:` counter),
- holds one of `MAX_CONCURRENT_CALLS` for 60 seconds, because no WebSocket ever follows (`ORPHAN_MS` in `src/limits.js`),
- and then charges a full-length call to the daily and total counters: `ceil(MAX_CALL_SECONDS / 60) + 1` minutes, five minutes with the defaults, of 20 per day and 200 in total (`maxCallMinutes` in `src/limits.js`). A `call_ended` line with `"outcome":"never_connected"` shows it.

The unsigned request does nothing to the limits while `/twiml` is enforced (the signature is checked first). If `/twiml` is not enforced, that request is admitted like a call too, which is also why that check fails. A restart resets all counters, so run the preflight early enough that five minutes do not matter, or restart afterwards on purpose (before the freeze).

**Run it once, not in a loop.** With the defaults four runs on one UTC day use up the whole daily budget of 20 minutes, and real callers are then refused until the next UTC day or a restart. A fifth run on the same day is refused itself (`MAX_CALLS_PER_CALLER_PER_DAY`), and the signed check then fails with a hint at the limits although nothing is wrong with the setup. Fix what a failed check names first, then run it again.

**What the preflight cannot see.** `health`, `unsigned /twiml is refused` and `signed /twiml gives ConversationRelay` ask the running service. The other four read the variables that `railway run` hands to the script. They describe the running service only if it was deployed with those variables: a variable changed in the dashboard is staged until someone deploys it ([staged changes](https://docs.railway.com/deployments/staged-changes)), so it can show here and not be live yet. The check for the unsigned request accepts any `403`; the health check before it is what shows that the address is this service.
