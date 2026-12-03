export const chatGptUsageUrl = 'https://chatgpt.com/settings/usage';
export const antigravityAgent = { id: 'agent:antigravity', label: 'Google Antigravity', provider: 'antigravity' };
export const isAntigravity = model => model?.id === antigravityAgent.id;
export const isChatGptPlan = model => model?.provider === 'chatgpt-plan';
export const canUseModel = model => isAntigravity(model) || (isChatGptPlan(model) ? model.connected : !!model?.hasKey);
