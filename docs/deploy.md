# Deploy

What to do when the service is down or a provider fails: [runbook.md](runbook.md).

The service runs as one Node web service. This page describes the free setup on Railway that the team uses, the alternative Render Blueprint, and what you need to host it yourself anywhere else.

## Requirements of any host

- Node 22 or newer, `npm ci --omit=dev` to build and `npm start` to run.
- A public HTTPS address that also accepts WebSocket connections on `/ws`.
- The server listens on `0.0.0.0` and the port in `PORT`.
- On `SIGTERM` the server refuses new calls (`/twiml` answers `503`), stays open at least 3 seconds for calls that were just answered, gives running calls up to 15 seconds to finish, tells the rest in one spoken sentence that the line is restarting (about eight seconds with its margin), hands them back to Twilio with a ConversationRelay `end` message, allows two and a half seconds for the sockets to close and one for the database, and exits. That is about 27 seconds at most. Give it at least 30 seconds before a forced kill; a host that kills sooner cuts those calls off mid-sentence.
- `GET /health` answers `{"status":"ok","uptimeSeconds":123}` and nothing else.

## Railway, free plan (what the team runs)

The production service runs on the free plan of [Railway](https://railway.com/), which [needs no payment method](https://docs.railway.com/pricing/free-plan). It gives $5 of usage per month; when that is used up, the service stops until the next month instead of being billed. The public address is `https://twilio-voice-ai-hackathon-production.up.railway.app`.

Setup in the Railway dashboard:

1. **New project**, paste the repository URL, **Deploy Repo**. Railway detects Node from `package.json` and runs `npm start`.
2. Service **Settings → Networking → Generate Domain**, target port `8080` (the server listens on `PORT`, default 8080).
3. **Settings → Deploy → Healthcheck Path**: `/health`.
4. Secrets go under **Variables**: `LLM_API_KEY` (the service reads the model key from it; it is the key of a free model tier created without a payment method, never a key of a paid API), `CALLER_HASH_SECRET` and `TWILIO_AUTH_TOKEN`, the account auth token, used only to check that requests come from Twilio (see [Signature check](../README.md#signature-check)). Set `PUBLIC_HOST` to the generated domain, without `https://`: the signature check and the TwiML then use this name and do not depend on the headers the proxy passes on (whether Railway overwrites an `X-Forwarded-Host` sent by a client is not verified). Leave `TWILIO_SIGNATURE_MODE` unset at first: the server then only reports mismatches, and until `/twiml` is enforced unsigned requests count against the call limits like real calls. After the first real call, set `TWILIO_SIGNATURE_MODE=enforce` if `signature_check` shows `"outcome":"valid"` for `/twiml`. If the `/ws` line shows a mismatch, add `TWILIO_SIGNATURE_WS_MODE=report` and tell the team: the URL form Twilio signs for the handshake is not documented.
5. Optional, for the memory of returning callers: files written inside the container are gone after a redeploy, so production keeps this memory in a free [Turso](https://turso.tech/pricing) database (free plan without a payment method; queries beyond the monthly quota [fail instead of being billed](https://docs.turso.tech/help/usage-and-billing)). Create a **libSQL** database with `turso db create <name>` (without `--tursodb`: the service uses the libSQL client), then set `TURSO_DATABASE_URL` (from `turso db show --url <name>`) and `TURSO_AUTH_TOKEN` (from `turso db tokens create <name>`) under **Variables**. Without them the service runs as before, keeps the memory in the process and loses it on every restart. What is stored is listed under [What we store](../README.md#what-we-store).
6. **Variables**: `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30`. Railway sends `SIGTERM` to the old deployment and by default gives it [0 seconds](https://docs.railway.com/deployments/reference) before the forced kill, so without this variable a restart, a redeploy or a move to another host by Railway ends running calls with a dead line. With it the shutdown described above has time to run ([draining time](https://docs.railway.com/deployments/deployment-teardown)). The variable costs nothing.

Deployed from the public URL, the service does not redeploy on its own. After a merge to `main`, use **Deploy latest commit** in the dashboard, or connect the repository through Railway's GitHub app for automatic deploys.

## Render, free plan

[`render.yaml`](../render.yaml) is a [Blueprint](https://render.com/docs/blueprint-spec) for one free web service in the Virginia region. It asks for `LLM_API_KEY` (the key of a free model tier) when the Blueprint is created and generates `CALLER_HASH_SECRET` itself. Set `plan: free` explicitly, because without it Render chooses a paid instance type. In December 2026 Render asked new accounts for a credit card to verify their identity, even for the free plan, so the team does not use it. The server falls back to `RENDER_EXTERNAL_HOSTNAME`, which Render sets.

### Keeping a free instance awake

Free instances on both platforms go to sleep when they have been idle for a while. Twilio waits only 15 seconds for the answer to `/twiml`, so a call to a sleeping service can fail.

What Railway's own documentation says (the only source here; the pages are by one vendor): on the [free plan](https://docs.railway.com/pricing/free-plan), "A service sleeps after 5 to 10 minutes without outbound traffic and wakes on the next request." and "Sleep is triggered by outbound inactivity, not by missing inbound traffic, so a service that keeps sending traffic stays awake". On the [serverless page](https://docs.railway.com/deployments/serverless): "Inbound requests are not measured directly, but anything your service sends in response to them is, so traffic that reaches your service will keep it awake." and "The first request sent to a slept service may return a 502 Bad Gateway response." So an answered request keeps the service awake; the question is only who sends the requests often enough. [Render](https://render.com/docs/free) sleeps a free instance after 15 minutes, with about a minute to wake up.

What staying awake costs: memory is billed by the minute while a service is awake, and the free plan's $5 a month covers about 500 MB of RAM around the clock ([free plan](https://docs.railway.com/pricing/free-plan)). When the $5 is used up, "your services stop until the next billing cycle", which is worse than sleeping ([runbook, section 7](runbook.md#7-the-hosts-free-monthly-allowance-is-used-up)). Staying awake is a choice, not a default.

Four things guard against a sleeping service:

1. **`KEEP_AWAKE_SECONDS`** (off by default). A timer inside the service requests its own `https://<PUBLIC_HOST>/health` every 60 to 600 seconds, which is outbound traffic. Use a value below five minutes, for example `240`. It needs to know its public host (`PUBLIC_HOST`, or `RENDER_EXTERNAL_HOSTNAME`, which Render sets); without one the service writes one `config_warning` and does nothing. A failed request is swallowed and logged at most once an hour. It is not switched on in any file of this repository; set it under **Variables** only after the team has looked at the usage it causes.
2. An external uptime monitor (for example the free plan of UptimeRobot) requesting `/health` every 5 minutes. Its requests keep the service awake in the same way.
3. [`.github/workflows/keepalive.yml`](../.github/workflows/keepalive.yml) requests `/health` every 10 minutes. The production address is set in `PUBLIC_BASE_URL` at the top of the file; with an empty value the job is skipped. This is longer than the sleep time, GitHub allows five minutes at the shortest, can delay or drop scheduled runs, and turns them off in public repositories after 60 days without activity. It cannot be relied on to keep the service awake.
4. A fallback URL on the phone number, see below.

## Signature check before the number goes public

`/twiml` must be on `TWILIO_SIGNATURE_MODE=enforce` before the phone number is shared publicly. The default with a token is `report`, which lets unsigned requests through; switch to `enforce` after the first real call shows `"outcome":"valid"` in the `signature_check` lines (see the [README](../README.md#signature-check)).

Without `TWILIO_AUTH_TOKEN` and with a public host (`PUBLIC_HOST` or `RENDER_EXTERNAL_HOSTNAME`), the service starts and `/health` works, but `/twiml` rejects every call and the log has one `config_warning` naming `TWILIO_AUTH_TOKEN`. Set the token to take calls. Only an explicit `TWILIO_SIGNATURE_MODE=off` accepts unsigned calls on a public host.

`/twiml` accepts only POST, which is Twilio's default for voice webhooks. Leave the number's webhook method on POST.

## Fallback URL for the phone number

If the primary webhook fails or times out, Twilio requests the number's fallback URL. Create a [TwiML Bin](https://www.twilio.com/docs/serverless/twiml-bins) with the following content, replace the host, and set the Bin as **Primary handler fails** on the number:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Hold on, I am putting you through to the support floor.</Say>
  <Pause length="20"/>
  <Redirect method="POST">https://your-service.up.railway.app/twiml</Redirect>
</Response>
```

The pause gives a sleeping instance time to start, and the redirect then hands the call to the service as usual. A failed redirect has no fallback of its own.

## Browser call

`/call` lets anyone call the characters from a browser, without a phone. Creating an API key and a TwiML App costs nothing; a browser call uses the Twilio credit like a phone call and goes through the same limits. Steps in the Twilio Console:

1. **API key:** Account → **API keys & tokens** → **Create API key**, type **Standard**. Copy the SID (`SK…`) and the secret; the secret is shown only once.
2. **TwiML App:** Phone Numbers → Manage → **TwiML apps** → **Create new TwiML App**. Voice **Request URL** `https://<your host>/twiml`, method **HTTP POST**. Save and copy its SID (`AP…`).
3. On the host, under **Variables**: `TWILIO_ACCOUNT_SID` (`AC…`, from the Console home page), `TWILIO_API_KEY`, `TWILIO_API_SECRET` and `TWILIO_TWIML_APP_SID`. Deploy.
4. Open `https://<your host>/call`, allow the microphone, press **Call**.

Without all four variables `/call` answers 404. The browser call is signed by Twilio like a phone call, so the [signature check](#signature-check-before-the-number-goes-public) covers it too.
