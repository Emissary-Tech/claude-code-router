# Emissary router for Claude Code

A Claude Code plugin that picks the model for every step of your session: your
prompt, every tool step, every subagent step. Your
[Emissary](https://www.withemissary.com) router decides which of Claude Haiku,
Sonnet and Opus can do each step, and at which effort, and the step runs on the
cheapest one that can.

Emissary only picks the model. Claude still runs on your own Claude login, the
same as without the plugin. If you run a model server of your own, some steps can
[run there instead](#4-run-some-steps-on-a-local-model-optional).

A line above the prompt shows what you saved:

```
Emissary: this turn $0.0007 vs $0.0190 on claude-opus-5.5 alone (96% saved) · session 94% saved
```

## Setup

You need three things: an Emissary account with an API key, a router, and the
plugin.

### 1. Sign up and create an API key

1. Sign up at [withemissary.com](https://www.withemissary.com).
2. Go to [Settings](https://www.withemissary.com/app/settings) and create an API key.
   Copy it: you'll paste it into the plugin in step 3.

Emissary charges a routing fee of $0.07 per million input tokens (1.75% of
Opus's input price), paid from your Emissary credits. Your Claude subscription
is used as normal.

### 2. Create the router

The plugin needs a router in **Proposal Mode** with the three Claude models and
effort routing turned on.

**In the dashboard:** go to [Routers](https://www.withemissary.com/app/router/new),
create a new router and set:

| Setting | Value |
| --- | --- |
| Name | `claude-code` |
| Mode | Proposal |
| Router model | Coding Router v5 (`emissary-model-router-shared-v5`) |
| Models | `claude-haiku-5.5`, `claude-sonnet-5.5`, `claude-opus-5.5` |
| Effort routing | On, for all three models |
| Default model | `claude-opus-5.5` |

Leave everything else as it is.

**Or with the API**, using the key from step 1:

```sh
curl https://api.withemissary.com/v1/routers \
  -H "Authorization: Bearer $EMISSARY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "claude-code",
    "mode": "proposal",
    "router_model": "emissary-model-router-shared-v5",
    "default": "claude-opus-5.5",
    "target_models": [
      { "name": "claude-haiku-5.5",  "effort_routing_enabled": true },
      { "name": "claude-sonnet-5.5", "effort_routing_enabled": true },
      { "name": "claude-opus-5.5",   "effort_routing_enabled": true }
    ]
  }'
```

The default model is what a step runs on when no cheaper model is confident it
can do it, so keep it the strongest one.

### 3. Install the plugin

At the prompt of a Claude Code session in your terminal:

```
/plugin install emissary-router --marketplace emissary-tech/claude-code-router
```

Answer `y` to add the marketplace, pick a scope (user is the usual one), then
paste your Emissary API key. If you named your router something other than
`claude-code`, enter its name too.

From a shell instead:

```sh
claude plugin install emissary-router --marketplace emissary-tech/claude-code-router
```

In the Claude desktop app: click + next to the prompt box, then Plugins, Add
marketplace with `emissary-tech/claude-code-router`, then Add plugin.

The plugin is active as soon as it is installed. Tested on Claude Code 2.1.337.

### 4. Run some steps on a local model (optional)

Skip this section to use Claude only.

If you run Qwen4-35B-A3B on a server of your own, the steps your router gives to
it run there, at no API cost. Claude answers the rest and picks up the work the
local model did.

1. **Start the server.** It must support the Anthropic Messages API
   (`/v1/messages`) and call the model `qwen4-35b-a3b`. With llama.cpp:

   ```sh
   llama-server -m <model.gguf> --alias qwen4-35b-a3b \
     --host 127.0.0.1 --port 8080 -c 131072 --jinja --reasoning off
   ```

   Keep reasoning off: Anthropic refuses another model's reasoning, which costs
   an extra request each time Claude takes over.

2. **Add the model to your router**, at a price of 0. This replaces the router's
   list of models, so it names all four:

   ```sh
   curl -X PATCH https://api.withemissary.com/v1/routers/claude-code \
     -H "Authorization: Bearer $EMISSARY_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{
       "target_models": [
         { "name": "claude-haiku-5.5",  "effort_routing_enabled": true },
         { "name": "claude-sonnet-5.5", "effort_routing_enabled": true },
         { "name": "claude-opus-5.5",   "effort_routing_enabled": true },
         {
           "name": "qwen4-35b-a3b",
           "context_window": 131072,
           "input_per_mtok": 0,
           "output_per_mtok": 0,
           "cache_read_per_mtok": 0,
           "cache_write_per_mtok": 0
         }
       ]
     }'
   ```

   Set `context_window` to your server's own limit (`-c` in llama.cpp). A step
   whose input and up to 8,000 tokens of output don't fit goes to Claude. Left
   out, it is 1,000,000, and long steps fail on your server before Claude
   answers them.

3. **Enter the server's URL**, for example `http://127.0.0.1:8080`, as the
   "Local model server URL" in the plugin's settings (`/plugin`, then
   `emissary-router`).

Before you rely on it:

- **Give it a large context.** Even an empty session sends about 14,000 tokens,
  and plugins and a long conversation add many more. Use 128K or more, ideally
  256K. Few steps fit a smaller one.
- **The first local step is slow**, because the server reads the whole
  conversation. Later ones reuse it. Claude Code drops an answer that has
  started and then stays silent for 180 seconds.
- **Your conversation still goes to Emissary**, which needs it to pick the model.

## What you'll see

- **The status line** shows each step's model and effort and why Emissary chose
  it, for example `emissary: claude-haiku-5-5 @low (cheapest_confident)`. A step
  on your own server reads
  `emissary: qwen4-35b-a3b on your local server (cheapest_confident)`.
- **The savings line** above the prompt compares what the session cost as
  routed against the same tokens on the router's default model alone, using
  your router's prices. When a step of the turn ran on a model other than the
  default, it shows the turn's comparison too. It is an estimate: a single model would write
  answers of its own length and read more from its prompt cache. A local step is
  compared with the default model reading the earlier conversation from its cache.

## When something goes wrong

Your session never stops because of Emissary. When the plugin can't get a
model from Emissary, each step keeps the model it would have used without the
plugin.

- **Out of Emissary credits.** Emissary pauses routing until you add credits.
  The plugin tells you with a notification (repeated at most every 10 minutes)
  and on the status line: `Emissary: out of credits for routing fees, so routing
  is paused.` Add credits in [Settings](https://www.withemissary.com/app/settings);
  routing resumes on the next step.
- **API key refused.** Same alert, asking you to check the key in the plugin's
  settings (`/plugin`, then `emissary-router`).
- **Router not found.** Same alert, asking you to check the router name.
- **A step fails at Anthropic** (overloaded, a dropped connection). Claude
  Code retries it, and the plugin sends the retry to the next model in
  Emissary's ranking for that step, then to the router's default.
- **Your local server is off or fails.** The step goes to the next model in
  Emissary's ranking, on Claude.
- **Emissary slow or unreachable.** If Emissary doesn't answer within 1.5
  seconds, the step goes ahead on its usual model.

## Switching models

Claude Code keeps each conversation as a thread on Anthropic's side, and a thread
keeps one model and effort. When Emissary picks a different model or effort
mid-turn, the switch costs about 150 ms while Claude Code starts a new thread on
the new model. Emissary weighs the prompt cache a switch gives up when it
decides, so it doesn't switch for small savings.

## Turning it off

Run `/plugin`, choose `emissary-router`, and disable or uninstall it.

## License

MIT
