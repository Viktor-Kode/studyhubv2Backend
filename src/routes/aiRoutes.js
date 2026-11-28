import express from 'express';
import multer from 'multer';
import {
    generateQuiz,
    generateNotes,
    saveStudyNote,
    getStudyNotes,
    deleteStudyNote,
    updateStudyNote,
    getQuestions,
    getQuizSessions,
    getQuizSession,
    deleteQuizSession,
    deleteQuestion,
    chatWithTutor,
    generateQuestionsFromPDF,
    extractTextFromPDF,
    fetchUrlContent
} from '../controllers/aiController.js';
import { protect } from '../middleware/authMiddleware.js';
import { checkAIUsage, checkQuizUsage } from '../middleware/usageMiddleware.js';
import { validate } from '../middleware/validate.js';
import {
    generateNotesSchema,
    generateQuizSchema,
    chatWithTutorSchema,
    saveStudyNoteSchema,
    fetchUrlSchema,
    generateGapQuizSchema,
    checkGapAnswerSchema,
    finishGapQuizSchema,
} from '../validators/aiValidators.js';
import { generateGapQuiz, checkGapAnswer, finishGapQuiz } from '../controllers/aiController.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// All AI routes require authentication for user data isolation
router.use(protect);

// Generate study notes (POST) - counts as AI usage
router.post('/notes', checkAIUsage, validate(generateNotesSchema), generateNotes);
// Save a study note (POST)
router.post('/notes/save', validate(saveStudyNoteSchema), saveStudyNote);
// Get all study notes (GET)
router.get('/notes', getStudyNotes);
// Delete a study note (DELETE)
router.delete('/notes/:id', deleteStudyNote);
// Update a study note (PUT)
router.put('/notes/:id', updateStudyNote);

// Generate a new quiz (POST)
router.post('/generate', validate(generateQuizSchema), checkQuizUsage, checkAIUsage, generateQuiz);
router.post('/generate-gap', validate(generateGapQuizSchema), checkQuizUsage, checkAIUsage, generateGapQuiz);
router.post('/check-gap-answer', validate(checkGapAnswerSchema), checkGapAnswer);
router.post('/finish-gap-quiz', validate(finishGapQuizSchema), finishGapQuiz);
// AI Tutor Chat (POST)
router.post('/chat', checkAIUsage, validate(chatWithTutorSchema), chatWithTutor);

// Fetch all individual questions (GET)
router.get('/questions', getQuestions);
// Delete an individual question (DELETE)
router.delete('/questions/:id', deleteQuestion);

// Generate questions from PDF (POST)
router.post('/generate-from-pdf', upload.single('pdf'), checkAIUsage, generateQuestionsFromPDF);

// Step 1 of Question Generation: Extract text from file
router.post('/extract', upload.single('pdf'), extractTextFromPDF);

// Fetch and extract content from a URL (POST)
router.post('/fetch-url', validate(fetchUrlSchema), fetchUrlContent);

// Quiz Sessions (History grouped by quiz)
router.get('/sessions', getQuizSessions);
router.get('/sessions/:id', getQuizSession);
router.delete('/sessions/:id', deleteQuizSession);

export default router;
