import type { Rectangle } from 'electron';

export const QUICK_CHAT_ID = 'topicPopup_quick_inbox';

export function quickChatBounds(area: Rectangle, anchor: Rectangle): Rectangle {
  const gap = 8;
  const width = Math.min(512, area.width - gap * 2);
  const height = Math.min(520, area.height - gap * 2);
  const center = anchor.x + anchor.width / 2;
  return {
    height,
    width,
    x: Math.round(
      Math.max(area.x + gap, Math.min(center - width / 2, area.x + area.width - width - gap)),
    ),
    y: area.y + gap,
  };
}
