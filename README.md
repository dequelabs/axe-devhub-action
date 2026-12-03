# axe-devhub-action

A GitHub Action that fetches accessibility results from Axe Developer Hub for a given commit and integrates them into your pull request workflow. Your test suite must already be instrumented with Axe Watcher and have uploaded results for the current commit before this action runs. See https://docs.deque.com/developer-hub/2/en/dh-github-action for more setup information.

## Permissions

The action comments on the pull request associated with the commit, so the calling job needs a token that can write to pull requests:

```yaml
permissions:
  contents: read         # only if the job also runs actions/checkout
  pull-requests: write   # add, update and hide the accessibility comment
```

Note that declaring a `permissions` block sets every scope you do not list to `none`, so include `contents: read` if the job checks out your repository.

Commenting is best effort. If the token cannot write — most commonly on a pull request from a fork, where `GITHUB_TOKEN` is always read-only — the action logs a warning and carries on; the accessibility result itself is unaffected.

## Axe Developer Hub API key

The `api_key` must belong to a user who is a member of the project. The membership can come from an individual grant or from a team grant. Any project role is enough. The user does not have to be a project admin.

If the server refuses the API key, the action stops after the first attempt and shows a permission error. These responses are permission errors:

- HTTP 401: the server did not accept the API key.
- HTTP 403: the API key cannot get access to the project.
- HTTP 404 with the message `Project not found`.

The action does not retry HTTP 400 and HTTP 501 either, because the same request gets the same answer. It stops after the first attempt and shows the server's message, or the status and the response body when there is no message. The action retries all other failures. `retry_count` sets how long it keeps trying. That time is the sum of `retry_count` waits of 1, 2, 4 ... seconds, each at most 600 seconds, which is about 17 minutes for the default of 10. While the results are not ready (HTTP 404) or are still being processed (HTTP 408), the action waits 2 seconds first, then doubles the wait after each retry, up to 15 seconds. After a server error (HTTP 5xx) or a failed connection, it waits 1, 2, 4 ... seconds, each at most 60 seconds, with a random part that makes each wait up to half shorter, so that jobs do not retry together. When the server answers HTTP 408, 500, 502, 503 or 504 with a `Retry-After` header that gives whole seconds and asks for a longer wait, the action waits that long when the wait fits inside the `retry_count` time, or while the action has made fewer than `retry_count` retries. The action never makes fewer than `retry_count` retries in total, unless the 5-minute limit on HTTP 429 throttling, an HTTP 400 or an HTTP 501 stops it first. Retries after HTTP 429 count toward that number. `retry_count` must be a whole number of at most 9 digits. Each request stops after at most 60 seconds and counts as a failure that is retried.

When the API answers HTTP 429 (throttled), the action waits at least the `Retry-After` seconds when the header gives whole seconds, plus a random part so that jobs do not retry together; the random part is cut so that the wait never goes past the 5 minutes. It stops after at most 5 minutes of throttling, or sooner when the `retry_count` time runs out and its retries are used up. When the next wait would go past the 5 minutes, the action stops with an error titled "Axe Developer Hub API rate limit". It says that the API refused the requests because too many were sent, how long the action waited, that the requested wait was longer than the action can wait, or that a `retry_count` of 0 allows no retry, when it stopped, and what to do next. When the `retry_count` time runs out first, the error shows the last failure that was not HTTP 429, or the throttling error when there was none.

## Inputs

| name                    | description                                                                                                              | required            | default                                                                                   |
|-------------------------|--------------------------------------------------------------------------------------------------------------------------|---------------------|-------------------------------------------------------------------------------------------|
| `api_key`               | Your Axe Developer Hub API key                                                                                           | :white_check_mark:  |                                                                                           |
| `project_id`            | The ID of your Axe Developer Hub project                                                                                 | :x:                 | Required for newer projects after December 9, 2025. Legacy projects will continue to work |
| `server_url`            | Axe server URL                                                                                                           | :x:                 | https://axe.deque.com                                                                     |
| `retry_count`           | How long to keep retrying a failed request, about 17 minutes for the default of 10. Permission errors, HTTP 400 and HTTP 501 are not retried. | :x:                 | 10                                                                                        |
| `github_token`          | Optional [PAT](https://docs.github.com/en/github/authenticating-to-github/creating-a-personal-access-token)              | :x:                 | `secrets.GITHUB_TOKEN`                                                                    |
| `enable_a11y_threshold` | Enable the a11y threshold, which will cause the action to fail if the number of violations is greater than the threshold | :x:                 | `false`                                                                                   |
| `commit_sha`            | Override the commit SHA to check status for                                                                              | :x:                 | github.sha                                                                                   |

## Outputs

| name                         | description                                        |
| ---------------------------- |----------------------------------------------------|
| `project`                    | Project name                                       |
| `project_id`                 | Project ID                                          |
| `axe_url`                    | URL for viewing axe issues detected on your commit |
| `issue_count`                | Number of axe issues detected                      |
| `created_at`                 | DateTime when run occurred                         |
| `resolved_issues`            | Number of axe issues resolved                      |
| `difference_in_page_states`  | Difference in number of page states detected       |
| `page_states`                | Number of page states detected                     |
| `issues_over_a11y_threshold` | Number of issues over a11y threshold               |
| `page_states_newly_scanned`  | Increase in page states per URL compared with the previous run on the same branch; empty when not reported |
| `page_states_no_longer_scanned` | Decrease in page states per URL compared with the previous run on the same branch; empty when not reported |
