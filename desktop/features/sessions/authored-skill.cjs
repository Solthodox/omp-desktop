const { MAX_IMAGES, savedImage } = require('../attachments/image-input.cjs');

// OMP persists the expanded instructions and the authored command separately.
// Only the latter, and the image blocks of the same message, belong in the feed.
function authoredSkill(message) {
  if (message?.role !== 'custom' || message.customType !== 'skill-prompt' ||
      message.attribution !== 'user' || message.synthetic === true) return;
  const read = key => typeof message.details?.[key] === 'string' ? message.details[key].trim() : '';
  const name = read('name'), args = read('args');
  const text = read('__queueChipText') || read('prompt') || (name ? `/skill:${name}${args ? ` ${args}` : ''}` : args);
  const blocks = [];
  let omitted = 0;
  if (Array.isArray(message.content)) for (const block of message.content) {
    if (block?.type !== 'image') continue;
    if (blocks.length < MAX_IMAGES) blocks.push(block);
    else omitted++;
  }
  return { text, blocks, omitted };
}

function skillTurn(skill, messageId) {
  const images = skill.blocks.map(savedImage).filter(Boolean);
  return { kind: 'user', messageId, text: skill.text, images,
    unavailableAttachments: skill.omitted + skill.blocks.length - images.length };
}

module.exports = { authoredSkill, skillTurn };
