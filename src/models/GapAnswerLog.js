import mongoose from 'mongoose';

const gapAnswerLogSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, default: Date.now, expires: 300 },
});

gapAnswerLogSchema.index({ userId: 1, createdAt: 1 });

const GapAnswerLog = mongoose.model('GapAnswerLog', gapAnswerLogSchema);
export default GapAnswerLog;
