<!-- Sent when a move is rolled back after the task was asked to stop. {{toChannel}} {{fromChannel}} are slugs. {{reason}} is one line. -->

The move to `#{{toChannel}}` was cancelled: {{reason}}.

The task is still in `#{{fromChannel}}`. Read `./here.json` and carry on. Restart any worker you stopped for the move.
