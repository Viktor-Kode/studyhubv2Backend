import mongoose from 'mongoose';

const studyPathLessonEventSchema = new mongoose.Schema({
  userId: { type: String, default: null, index: true },
  anonymousSessionId: { type: String, default: null, index: true },
  topicId: { type: String, required: true, index: true },
  nodeId: { type: Number, required: true },
  event: { type: String, enum: ['lesson_opened', 'quick_check_answered', 'quiz_answer_wrong', 'quiz_answered', 'quiz_revealed'], required: true },
  result: { type: String, enum: ['knew', 'not_yet', 'correct', 'correct_with_help', 'revealed'], default: null },
  quizKey: { type: String, enum: ['quiz1', 'quiz2'], default: null },
  attempt: { type: Number, enum: [1, 2], default: null }
}, { timestamps: true });

studyPathLessonEventSchema.index({ topicId: 1, nodeId: 1, event: 1, createdAt: -1 });

export default mongoose.model('StudyPathLessonEvent', studyPathLessonEventSchema);
