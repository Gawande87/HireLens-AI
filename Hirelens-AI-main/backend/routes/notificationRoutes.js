const express = require('express');
const mongoose = require('mongoose');
const { requireAuth } = require('../middleware/authMiddleware');
const Notification = require('../models/Notification');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res, next) => {
  try {
    const notifications = await Notification.find({ recipientId: req.user.sub })
      .sort('-createdAt')
      .limit(100)
      .lean();
    res.json(notifications);
  } catch (error) { next(error); }
});

router.patch('/:id/read', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid notification id' });
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipientId: req.user.sub },
      { $set: { readAt: new Date() } },
      { new: true }
    );
    if (!notification) return res.status(404).json({ error: 'Notification not found' });
    res.json(notification);
  } catch (error) { next(error); }
});

module.exports = router;
