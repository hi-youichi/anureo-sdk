export {
  agent,
  parallel,
  pipeline,
  runDurable as workflow,
  journaledCall,
  prepareOutputSchema,
  isDroppedOutcome,
} from '@anureo/compose'
export type {
  AgentOptions,
  JournaledCall,
  DurableRunOptions as WorkflowOptions,
  DurableRunContext as WorkflowContext,
  DurableRunResult as WorkflowResult,
} from '@anureo/compose'
