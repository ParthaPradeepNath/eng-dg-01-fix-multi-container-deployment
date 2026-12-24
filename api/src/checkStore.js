import { Schema, model } from 'mongoose';

export const CHECK_CATEGORIES = Object.freeze([
  'Network',
  'Boot order',
  'Config',
  'Persistence',
  'Proxy',
  'General',
]);

const checkSchema = new Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 280, default: '' },
    category: { type: String, enum: CHECK_CATEGORIES, default: 'General' },
    passed: { type: Boolean, default: false },
    position: { type: Number, default: 0 },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

export const Check = model('Check', checkSchema);

export function toPublicCheck(doc) {
  if (!doc) return null;

  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const { _id, ...rest } = plain;
  return { id: String(_id), ...rest };
}

export function createCheckStore(checkModel = Check) {
  return {
    async seedIfEmpty(items) {
      const existing = await checkModel.estimatedDocumentCount();
      if (existing > 0) return 0;

      const docs = items.map((item, index) => ({ ...item, position: index }));
      await checkModel.insertMany(docs);
      return docs.length;
    },

    async list() {
      const docs = await checkModel.find().sort({ position: 1, createdAt: 1 }).lean();
      return docs.map(toPublicCheck);
    },

    async create(data) {
      const last = await checkModel.findOne().sort({ position: -1 }).select('position').lean();
      const created = await checkModel.create({
        ...data,
        position: (last?.position ?? -1) + 1,
      });
      return toPublicCheck(created);
    },

    async update(id, patch) {
      const updated = await checkModel
        .findByIdAndUpdate(id, { $set: patch }, { returnDocument: 'after', runValidators: true })
        .lean();
      return toPublicCheck(updated);
    },

    async remove(id) {
      const removed = await checkModel.findByIdAndDelete(id).lean();
      return toPublicCheck(removed);
    },
  };
}
