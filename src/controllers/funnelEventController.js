import FunnelEvent from '../models/FunnelEvent.js';

const getUtcDayBounds = (date = new Date()) => {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
};

export const logFunnelEvent = async (req, res) => {
  try {
    const userId = req.user?._id?.toString();
    if (!userId) return res.status(401).json({ success: false, message: 'Authentication required.' });

    if (req.body.event === 'first_path_popup_shown') {
      const { start, end } = getUtcDayBounds();
      const duplicate = await FunnelEvent.exists({ userId, event: req.body.event, createdAt: { $gte: start, $lt: end } });
      if (duplicate) return res.status(200).json({ success: true, duplicate: true });
    }

    await FunnelEvent.create({ userId, event: req.body.event, ...(req.body.meta ? { meta: req.body.meta } : {}) });
    return res.status(201).json({ success: true });
  } catch (error) {
    console.error('[Funnel Event] Failed to log event:', error.message);
    return res.status(500).json({ success: false, message: 'Could not log funnel event.' });
  }
};
