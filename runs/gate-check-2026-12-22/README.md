# Does the gate refuse a bad change?

A check done by hand on 22 December 2026, not part of any night.

Every repair so far passed SonarQube, so nothing showed the gate saying no. To see it, `planted.ts`
(three deliberate bugs) was committed on a scratch branch of a local clone of `big14way/raise3personal`
and handed to the same gate function a night uses (`sonarGate` in `src/gate.ts`), with the pull request
key `gate-check-bad-1`. The branch was never pushed.

`result.json` is what the gate returned: status `failed`, reliability rating 3 against a threshold of 1,
five issues, all in the planted file. SonarQube Cloud's own answer:

https://sonarcloud.io/api/qualitygates/project_status?projectKey=big14way_raise3personal&pullRequest=gate-check-bad-1

In a night, a result like this sends the change back to Tirion once, and if the gate still says no the
repair is recorded as refused and no pull request is opened.
