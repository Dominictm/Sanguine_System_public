'use strict';

function reasoningAllowed() {
  return process.env.AI_ALLOW_REASONING !== 'false';
}

function reasoningOptions(provider, model = '') {
  if (reasoningAllowed()) return {};
  switch (provider) {
    case 'openrouter':
      return { reasoning: { enabled: false } };
    case 'llamacpp':
      return { chat_template_kwargs: { enable_thinking: false } };
    case 'lmstudio':
      return { reasoning_effort: 'none' };
    case 'openai':
      return /^gpt-5\.[1245](?:-\d{4}-\d{2}-\d{2})?$/.test(model)
        ? { reasoning_effort: 'none' } : {};
    case 'gemini':
      return /^gemini-2\.5-flash(?:-lite)?(?:$|-preview\b|-00[0-9]$)/.test(model)
        ? { thinkingConfig: { thinkingBudget: 0 } } : {};
    case 'anthropic':
      if (/^claude-sonnet-5-5(?:$|-\d{8}$)/.test(model)) return { thinking: { type: 'between_tools' } };
      return /^claude-(?:opus-5|sonnet-5|haiku-5-5)(?:$|-\d{8}$)/.test(model)
        ? { thinking: { type: 'disabled' } } : {};
    default:
      return {};
  }
}

module.exports = { reasoningAllowed, reasoningOptions };
