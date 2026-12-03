# Checkpoints from @anureo/workflow 0.3.16

The files are unedited output from the published `@anureo/workflow@0.3.16`
package. In both runs, the name is `legacy`, the revision is `1`, and the
input is `{ value: 'from release' }`. The body calls `journaledCall` with prompt
`lookup` and canonical options `{ value: input.value }`.

The `completed` operation returns the input value. The `unknown` operation
throws `new HarnessSdkError('NATIVE_FAILED', 'fixture outcome unknown', false, true)`
from `@anureo/sdk@0.3.16`. The CLI regression copies the checkpoints into a
fresh project and checks that neither operation dispatches during resume.
