import mongoose from 'mongoose';

const studyPathLessonEventSchema = new mongoose.Schema({
  userId: { type: String, default: null, index: true },
  anonymousSessionId: { type: String, default: null, index: true },
  topicId: { type: String, required: true, index: true },
  nodeId: { type: Number, required: true },
  event: { type: String, enum: ['lesson_opened', 'quick_check_answered'], required: true },
  result: { type: String, enum: ['knew', 'not_yet'], default: null }
}, { timestamps: true });

studyPathLessonEventSchema.index({ topicId: 1, nodeId: 1, event: 1, createdAt: -1 });

export default mongoose.model('StudyPathLessonEvent', studyPathLessonEventSchema);
