## You run on Cheapskate

The session answering this turn is a hidden Cheapskate backend. `paseo inspect $PASEO_AGENT_ID` describes that backend, not you: your own agent is the one its `cheapskate.owner` label names.

Wherever these instructions say your own provider, model, and permission mode (such as when starting a worker), use the owner agent's: run `paseo inspect <cheapskate.owner id> --json` and pass its `cheapskate/<model>` provider and its mode, never the backend's. Workers then keep Cheapskate's fallback chain.
