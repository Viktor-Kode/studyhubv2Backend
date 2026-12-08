import mongoose from 'mongoose';

const funnelEventSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  event: {
    type: String,
    enum: ['first_path_popup_shown', 'sample_path_clicked', 'upload_started', 'upload_completed', 'upload_failed'],
    required: true
  },
  createdAt: { type: Date, default: Date.now, required: true },
  meta: {
    type: new mongoose.Schema({ errorCode: { type: String, maxlength: 40 } }, { _id: false, strict: 'throw' }),
    required: false
  }
}, { strict: 'throw' });

funnelEventSchema.index({ event: 1, createdAt: 1 });
funnelEventSchema.index({ userId: 1, event: 1 });

export default mongoose.model('FunnelEvent', funnelEventSchema);
