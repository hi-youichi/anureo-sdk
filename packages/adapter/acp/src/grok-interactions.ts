import { RequestError } from '@agentclientprotocol/sdk';
import type { ApprovalInteraction, InteractionResponse, UserInputInteraction, UserQuestion } from '@anureo/protocol';
import { record } from './mapping';

export const GROK_PLAN_REVIEW_EXTENSION = { name: 'x-anureo/grok-plan-review', version: '1' } as const;

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new RequestError(-32602, `Invalid Grok ${field}`);
  return value;
}

export const GROK_FOLDER_TRUST_EXTENSION = { name: 'x-anureo/grok-folder-trust', version: '1' } as const;

export function grokFolderTrust(value: unknown) {
  const params = record(value);
  const sessionId = requiredString(params.sessionId, 'session ID');
  const cwd = requiredString(params.cwd, 'working directory');
  const workspace = requiredString(params.workspace, 'workspace');
  if (!Array.isArray(params.configKinds)) throw new RequestError(-32602, 'Invalid Grok workspace configuration kinds');
  const configKinds = params.configKinds.filter((kind): kind is string => typeof kind === 'string' && /^[a-z_-]{1,40}$/i.test(kind)).slice(0, 25);
  const request: Omit<ApprovalInteraction, 'interactionId'> = {
    kind: 'approval',
    presentation: 'folderTrust',
    title: 'Trust this Grok workspace?',
    input: { workspace, configKinds },
    options: [
      { id: 'reject', label: 'Keep project configuration disabled', semantic: 'deny' },
      { id: 'trust', label: 'Trust this workspace', description: 'Apply this trust decision to Grok sessions using this workspace.' },
    ],
  };
  return {
    sessionId, cwd, workspace, request,
    respond(answer: InteractionResponse | null) {
      return { outcome: answer?.kind === 'approval' && answer.optionId === 'trust' ? 'trust' : 'reject' } as const;
    },
  };
}

export function grokPlanApproval(value: unknown) {
  const params = record(value);
  const sessionId = requiredString(params.sessionId, 'session ID');
  const plan = typeof params.planContent === 'string' ? params.planContent : undefined;
  const request: Omit<ApprovalInteraction, 'interactionId'> = {
    kind: 'approval',
    presentation: 'planReview',
    itemId: requiredString(params.toolCallId, 'tool call ID'),
    title: 'Review the Grok Build plan',
    options: [
      { id: 'approved', label: 'Approve and implement', semantic: 'allowOnce' },
      { id: 'cancelled', label: 'Keep planning', semantic: 'deny', ...(plan?.trim() ? { allowsFeedback: true } : {}) },
      { id: 'abandoned', label: 'Abandon the plan', semantic: 'cancel' },
    ],
    ...(plan !== undefined ? { input: { plan } } : {}),
  };
  return {
    sessionId, request,
    respond(answer: InteractionResponse | null) {
      const selected = answer?.kind === 'approval' ? request.options.find(option => option.id === answer.optionId) : undefined;
      const feedback = selected?.allowsFeedback && answer?.kind === 'approval' ? answer.feedback : undefined;
      return { outcome: selected?.id ?? 'cancelled', ...(feedback?.trim() ? { feedback } : {}) };
    },
  };
}

export function grokUserQuestion(value: unknown) {
  const params = record(value);
  const sessionId = requiredString(params.sessionId, 'session ID');
  if (!Array.isArray(params.questions) || !params.questions.length) throw new RequestError(-32602, 'Missing Grok questions');
  const questions = params.questions.map((raw: unknown, index: number) => {
    const question = record(raw);
    const prompt = requiredString(question.question, 'question');
    const multiple = question.multiSelect === true || question.multi_select === true;
    if (!Array.isArray(question.options)) throw new RequestError(-32602, 'Invalid Grok question options');
    const options = question.options.map((rawOption: unknown, optionIndex: number) => {
      const option = record(rawOption);
      return {
        id: `option-${optionIndex}`,
        label: requiredString(option.label, 'option label'),
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
        ...(!multiple && typeof option.preview === 'string' && option.preview.trim() ? { preview: option.preview } : {}),
      };
    });
    return { id: `question-${index}`, prompt, options, multiple, required: false, allowOther: true, allowsNotes: options.length > 0 };
  });
  if (new Set(questions.map(question => question.prompt)).size !== questions.length) {
    throw new RequestError(-32602, 'Duplicate Grok question text');
  }

  const isPlan = params.mode === 'plan';
  const planAction: UserQuestion = {
    id: 'action', prompt: 'How should Grok Build continue planning?', required: false,
    options: [
      { id: 'answer', label: 'Submit answers' },
      { id: 'chat_about_this', label: 'Discuss the questions' },
      { id: 'skip_interview', label: 'Skip the questions and continue planning' },
    ],
  };
  const request: Omit<UserInputInteraction, 'interactionId'> = {
    kind: 'userInput', itemId: requiredString(params.toolCallId, 'tool call ID'),
    questions: [...(isPlan ? [planAction] : []), ...questions],
  };
  return {
    sessionId, request,
    respond(answer: InteractionResponse | null) {
      if (answer?.kind !== 'userInput') return { outcome: 'cancelled' };
      const answers: [string, string[]][] = [];
      const annotations: [string, { preview?: string; notes?: string }][] = [];
      for (const question of questions) {
        const value = answer.answers[question.id];
        const values = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
        const labels: string[] = [];
        const notes: string[] = [];
        let preview: string | undefined;
        for (const value of values) {
          if (typeof value !== 'string' || !value.trim()) continue;
          const option = question.options.find(option => option.id === value);
          if (option) { labels.push(option.label); preview = option.preview; }
          else notes.push(value);
        }
        const note = answer.notes?.[question.id];
        if (question.allowsNotes && typeof note === 'string' && note.trim()) notes.push(note);
        if (notes.length && !labels.length) labels.push('Other');
        if (!labels.length) continue;
        answers.push([question.prompt, labels]);
        if ((labels.length === 1 && preview) || notes.length) annotations.push([question.prompt, {
          ...(labels.length === 1 && preview ? { preview } : {}), ...(notes.length ? { notes: notes.join('\n') } : {}),
        }]);
      }
      const action = answer.answers.action;
      if (isPlan && (action === 'chat_about_this' || action === 'skip_interview')) {
        return { outcome: action, partial_answers: Object.fromEntries(answers.map(([question, labels]) => [question, labels.join(', ')])) };
      }
      return {
        outcome: 'accepted', answers: Object.fromEntries(answers),
        ...(annotations.length ? { annotations: Object.fromEntries(annotations) } : {}),
      };
    },
  };
}
