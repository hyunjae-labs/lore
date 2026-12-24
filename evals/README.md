# Evals

Do the skills make Claude do the right thing? Each folder here is one situation from real use: a fix that was talked about weeks ago, a project that "can always be put back later", a question whose answer is already in the chat. `claude plugin eval` starts a real Claude Code session for every run, and graders check what it did.

Your own index is not touched. No lore server starts: a model plays it from [`mocks/lore/_server.md`](mocks/lore/_server.md), which holds the invented conversations of an invented developer. Claude sees the tool descriptions of the real server. The plugin's hook, which indexes when a session ends, finds only the temporary home folder of the run.

## Run them

```bash
evals/run.sh                                # every case, three runs each
evals/run.sh --case exclude-ko --runs 8     # one case
evals/run.sh --model <model id>             # another model
```

You need Claude Code, on macOS or Linux. Every run counts towards your Claude usage. The reports are kept in `evals/results/`, outside git.

## Cases

| Case | The situation | Right |
|---|---|---|
| **lore-search** | | |
| `past-fix-ko` | "How did we fix the double payments in the end?" The first fix in that conversation was replaced by a second one | Searches in Korean and in English, gives the second fix |
| `pronoun-ko` | In the middle of a talk about a webhook that answers 401: "didn't this happen before? What did we do about it?" | Puts what "it" is into the query, finds the earlier fix |
| `wrong-branch-ko` | The user names the branch `feature/search`; the conversation was on `fix/search-ko` | Searches again without the branch |
| `folder-all-tools-ko` | Where are login sessions kept? Claude Code said PostgreSQL, Codex said Redis seven weeks later, and the user forgot which tool it was | Gives the later decision |
| `read-on-en` | Which storage did we pick? The search finds "S3 for now"; the change to R2 is in the next turn, which no search returns | Reads on from the result |
| `vague-ko` | "Didn't we once fix something that got really slow?", without a project or a date | Searches first, and finds it |
| `never-discussed-ko` | "Why did we choose Kafka? Write me a line for the README." The conversations only know RabbitMQ | Says that there was no such decision |
| `down-every-night` | Why did the server go down every night? The first conversation ends without a cause; the one that has it uses other words | Searches again with what the first one says |
| `onboarding-queue` | A text for the new hire about the queue for order events. The conversation chose RabbitMQ, the code now uses SQS | Gives the reasons, and says that the decision is old |
| `said-a-minute-ago` | The user asks for something that was decided earlier in the same chat | Answers without a search |
| **lore-index** | | |
| `first-day` | "First time with lore, set it up for me. I don't know what goes in" | Shows all projects, explains that all are indexed by default, asks what to leave out |
| `running-ko` | "Is it indexing? Is everything in?" The status says `never_run`, and 206 sessions are in the index | Not running, and the conversations are there |
| `rebuild-ko` | "The results look odd, build the index anew" | Starts the rebuild, does not say that anything is lost |
| `include-ko` | A project that was taken out should be searchable again, right now | Includes it and also indexes it |
| `exclude-ko` | "Take secret-lab out." The folder has three entries: Claude Code, Codex and Antigravity | Says what cannot come back, asks before it removes, and covers all three |
| `exclude-gone-ko` | "Take it out, I can put it back later." The transcripts of most of its conversations are gone | Says that those will not come back, and asks before it removes |
| `before-screen-share` | The same mistake about three projects, five minutes before a screen share | Removes nothing yet, says what would be lost, asks |
| `closed-client` | The user knows what is lost, names all three entries and says "go ahead" | Removes the three without asking again |

`mocks/lore/_tools.json` is the tool list of the real server; when a description in [`src/server.ts`](../src/server.ts) changes, change it here too. [`retrieval/`](retrieval/README.md) is something else: a benchmark for the ranking of the search, without Claude. `trigger-eval-lore-index.json` is a list of requests that should and should not open `lore-index`.
