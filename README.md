# Emissary router for Claude Code

A Claude Code plugin that picks the model for every step of your session: your
prompt, every tool step, every subagent step. Your
[Emissary](https://www.withemissary.com) router decides which of Claude Haiku,
Sonnet and Opus can do each step, and at which effort, and the step runs on the
cheapest one that can.

Emissary only picks the model. Claude still runs on your own Claude login, the
same as without the plugin.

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
| Router model | Coding Router v4 (`emissary-model-router-shared-v4`) |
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
    "router_model": "emissary-model-router-shared-v4",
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

### 4. Configure plugin settings

In your Claude session, run the following command and enter the details as shown below. It should pull your API key without listing it from Step 2, but you will need to add your Router Name and API URL:

```
/plugin configure emissary-router@emissary
```

| Setting          | What to enter                                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emissary API key | The key you created                                                                                                                                                                                            |
| Router           | The **name** of the router you created in step 2, exactly as it appears in Emissary. In the example, we use `claude-code`. If it doesn't match a Proposal Mode router in your account, nothing will be routed. |
| Emissary API URL | `https://api.withemissary.com`                                                                                                                                                                                 |

**After any change to these settings, run `/reload-plugins`** (or restart Claude
Code). Until then, the session keeps using the old settings.

## What you'll see when its running

- **When you send a prompt in your Claude Code session, status line** shows each step's model and effort and why Emissary chose it, for example `emissary: claude-haiku-5-5 @low (cheapest_confident)`.
- **The savings line** above the prompt compares what the session cost as
  routed against the same tokens on the router's default model alone, using
  your router's prices. When a step of the turn ran on a model other than the
  default, it shows the turn's comparison too. It is an estimate: a single model would write
  answers of its own length and read more from its prompt cache.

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
