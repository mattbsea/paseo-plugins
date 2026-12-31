<!--
Sent to a task's agent when its summary says `working` but nothing of the task is running: once by
the plugin's 30-minute check, and again whenever the captain presses Nudge. No placeholders.
-->
<firstmate-tasks-nudge>
Your summary says `working`, but neither you nor any of your workers is running. Read `./here.json` and your summary, check on your workers, and carry on. If you cannot, or you are finished or waiting on something, write the real state to `summary.md` (`question`, `review`, `waiting` or `failed`) before you stop.
</firstmate-tasks-nudge>
