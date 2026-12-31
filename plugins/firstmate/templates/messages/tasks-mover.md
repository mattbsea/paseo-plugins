<!-- The first message of a short-lived mover (`firstmate.role=task-mover`). The plugin runs the move; this agent must not edit the task. {{taskId}} {{fromChannel}} {{toChannel}}. -->

You are moving task `{{taskId}}` from `#{{fromChannel}}` to `#{{toChannel}}`.

The plugin runs `fm-tasks move apply` and `fm-tasks move fix`. Do not rename folders, rewrite files, or edit the task. Reply `ready` and stop.
