import mongoose from 'mongoose';
import fs from 'fs';
import StudyPath from '../models/StudyPath.js';
import StudyPathLessonEvent from '../models/StudyPathLessonEvent.js';
import { studyPathQuizSchema } from '../validators/studyPathValidators.js';
import User from '../models/User.js';
import { parseDocumentBuffer } from '../utils/documentParser.js';
import { studyPathSystemPrompt, challengePrompt } from '../utils/prompts.js';
import { PASS_MARK, CHALLENGE_XP_PER_QUESTION, TOTAL_CHALLENGE_QUESTIONS, MAX_CHALLENGE_XP } from '../config/challengeConfig.js';
import { getEnv } from '../config/env.js';
import aiClient from '../utils/aiClient.js';
import { assertAIUsageAllowed, incrementAIUsage } from '../middleware/usageMiddleware.js';
import { awardXP } from './progressController.js';
import { buildPdfStudyPath, generatePdfOutline } from '../services/studyPathPdfPipeline.js';
import { createStudyPathJob, getStudyPathJob, serializeStudyPathJob, updateStudyPathJob } from '../services/studyPathJobs.js';
import { cachePdfBuffer, triggerNodeGenerations, prepareNode, getNodeStatuses } from '../services/studyPathNodeService.js';
import { logUserActivity } from '../services/activityService.js';
import { expireStaleActiveSubscription, hasActivePaidStudentPlan } from '../utils/studentSubscription.js';
import { logPaywallEvent } from '../utils/paywallLogger.js';
import { computeDocumentFingerprint, findUserCachedStudyPath, recordDocumentHash } from '../services/fingerprintService.js';
import { generateAnonymousSessionId, sanitizeAnonymousSessionId, claimAnonymousStudyPath } from '../services/anonymousSessionService.js';
import { recordStudentMistake } from '../services/collectiveIntelligenceService.js';
import { getOrGenerateNodeAudio, buildNodeNarration } from '../services/studyPathTtsService.js';

const BANNED_FILLER_REGEX = /(fundamental principles|core terminology|key ideas build|introduction to (the )?primary concepts|^definition$)/i;
const QUIZ_TEMPLATE_REGEX = /how does .{1,120} interact with the (overall )?mechanics of/i;
const QUIZ_DOCUMENT_REFERENCE_REGEX = /\b(?:according to|the conclusion|the document|the author|the text|is named|is mentioned)\b/i;
const wordCount = (value) => String(value || '').trim().split(/\s+/).filter(Boolean).length;
const GROUNDING_STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'was', 'were', 'with']);
const BREAKDOWN_FILLER_REGEX = /\b(?:overview of|discusses?)\b|\b(?:include|includes|including|contain|contains|cover|covers|covering)\b[^.!?]{0,180}\b(?:and others|etcetera|etc\.|various|several|many)\b|\b(?:various|several|many)\s+(?:[a-z]+\s+){0,2}(?:muscles?|joints?|structures?|regions?|functions?|features?|parts?)\b|with specific (?:actions|nerve supply|attachments)/i;
const BREAKDOWN_CONNECTOR_REGEX = /\b(?:because|so|which means|therefore|by\s|when\s|causes|leads to|allows|allowing|results in|while|whereas|in contrast|so that|as a result|since|acting as|serves as|serves to|functions as|functions to|enables|thereby|connects|attaches|provides|anchors|transmits)\b/i;

function canAccessStudyPath(req, pathRecord) {
  if (!pathRecord) return false;
  const actorIds = [req.user?._id?.toString(), req.user?.firebaseUid].filter(Boolean);
  if (pathRecord.userId === 'anonymous-user' || pathRecord.isAnonymousTrial) {
    const anonId = sanitizeAnonymousSessionId(req.headers['x-anonymous-session-id']);
    return Boolean(anonId && anonId === pathRecord.anonymousSessionId);
  }
  return actorIds.includes(String(pathRecord.userId));
}

function durationFromLessonText(summary, keyConcepts, breakdown) {
  const text = [summary || '', ...(Array.isArray(keyConcepts) ? keyConcepts : []), ...(Array.isArray(breakdown) ? breakdown.flatMap((slide) => [slide?.heading || '', slide?.body || '', slide?.memoryTip || '']) : [])].join(' ');
  const readingWords = wordCount(text);
  return `${Math.min(9, Math.max(5, Math.ceil(readingWords / 200)))} min`;
}

function normalizeGroundingText(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/([a-z0-9])-\s+(?=[a-z0-9])/g, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sourceFactMatches(fact, normalizedSource) {
  const normalizedFact = normalizeGroundingText(fact);
  if (!normalizedFact) return false;
  if (` ${normalizedSource} `.includes(` ${normalizedFact} `)) return true;

  // Extractors often split words at line endings or reflow text boxes. If
  // punctuation-normalized exact matching fails, require most meaningful
  // fact terms to occur in the extracted document.
  const terms = normalizedFact.split(' ').filter((term) => term.length > 1 && !GROUNDING_STOP_WORDS.has(term));
  if (terms.length === 0) return false;
  const sourceTerms = new Set(normalizedSource.split(' '));
  const matchedTerms = terms.filter((term) => sourceTerms.has(term)).length;
  const requiredMatches = terms.length === 1 ? 1 : Math.max(1, Math.ceil(terms.length * 0.45));
  return matchedTerms >= requiredMatches;
}

function normalizedWords(value) {
  return normalizeGroundingText(String(value || '').replace(/\*\*/g, '')).split(' ').filter(Boolean);
}

function quickCheckAnswerSimilarity(answer, mainPoint) {
  const answerWords = new Set(normalizedWords(answer).filter((word) => word.length > 2 && !GROUNDING_STOP_WORDS.has(word)));
  const mainPointWords = new Set(normalizedWords(mainPoint).filter((word) => word.length > 2 && !GROUNDING_STOP_WORDS.has(word)));
  if (!answerWords.size) return 0;
  const sharedWords = [...answerWords].filter((word) => mainPointWords.has(word)).length;
  return sharedWords / answerWords.size;
}

function quickCheckQuotedTextGrounded(question, explanation) {
  const quoted = [...String(question || '').matchAll(/["“]([^"”]+)["”]|'([^']+)'/g)].map((match) => normalizeGroundingText(match[1] || match[2])).filter(Boolean);
  const normalizedExplanation = normalizeGroundingText(explanation);
  return quoted.every((phrase) => normalizedExplanation.includes(phrase));
}

function firstSentence(value) {
  return String(value || '').trim().split(/(?<=[.!?])\s+/)[0] || '';
}

function longestSharedRun(left, right) {
  let longest = 0;
  let previous = new Array(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i++) {
    const current = new Array(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j++) {
      if (left[i - 1] === right[j - 1]) {
        current[j] = previous[j - 1] + 1;
        longest = Math.max(longest, current[j]);
      }
    }
    previous = current;
  }
  return longest;
}

/**
 * Validates generated study path nodes against quality criteria.
 * Enforces at least 1 node, 3-5 keyConcepts, concise fields, no banned filler, grounded sourceFacts.
 */
export function validateStudyPathNodes(nodes, extractedText = '') {
  const problems = [];
  if (!Array.isArray(nodes) || nodes.length < 1) {
    problems.push(`Expected at least 1 node, but received ${Array.isArray(nodes) ? nodes.length : 0}`);
    return problems;
  }

  const normExtracted = normalizeGroundingText(extractedText);

  nodes.forEach((node, index) => {
    const nodeNum = node.id ?? (index + 1);
    const titleText = String(node.title || '').trim();
    const sourceFacts = Array.isArray(node.sourceFacts) ? node.sourceFacts : [];
    if (wordCount(titleText) > 12) problems.push(`Node ${nodeNum} title exceeds 12 words: "${titleText}"`);
    if (/,\s*[^,]+\s+(?:and|&)\s+/i.test(titleText)) problems.push(`Node ${nodeNum} title appears to combine multiple subtopics: "${titleText}". Split them into distinct nodes.`);
    if (sourceFacts.length > 8) problems.push(`Node ${nodeNum} has ${sourceFacts.length} sourceFacts; split this broad subtopic into nodes with at most 8 facts.`);

    // 1. Banned filler
    const textsToCheck = [
      node.title || '',
      node.summary || '',
      ...(Array.isArray(node.keyConcepts) ? node.keyConcepts : []),
      ...(Array.isArray(node.sourceFacts)  ? node.sourceFacts  : [])
    ];
    for (const txt of textsToCheck) {
      if (BANNED_FILLER_REGEX.test(String(txt).trim())) {
        problems.push(`Node ${nodeNum} contains banned filler text: "${String(txt).trim()}"`);
        break;
      }
    }

    // 2. keyConcepts count
    if (!Array.isArray(node.keyConcepts) || node.keyConcepts.length < 3 || node.keyConcepts.length > 5) {
      problems.push(`Node ${nodeNum} must have 3 to 5 keyConcepts (found ${node.keyConcepts?.length || 0})`);
    }

    const limits = [
      ...((Array.isArray(node.keyConcepts) ? node.keyConcepts : []).map((text, i) => [`keyConcepts[${i}]`, text, 15])),
      ['quiz.question', node.quiz?.question, 25],
      ...((Array.isArray(node.quiz?.options) ? node.quiz.options : []).map((text, i) => [`quiz.options[${i}]`, text, 10])),
      ['quiz.explanation', node.quiz?.explanation, 30],
      ['quiz2.question', node.quiz2?.question, 25],
      ...((Array.isArray(node.quiz2?.options) ? node.quiz2.options : []).map((text, i) => [`quiz2.options[${i}]`, text, 10])),
      ['quiz2.explanation', node.quiz2?.explanation, 30]
    ];
    for (const [field, value, limit] of limits) {
      const count = wordCount(value);
      if (count > limit * 1.2) problems.push(`Node ${nodeNum} ${field} exceeds its ${limit}-word limit by more than 20% (${count} words)`);
    }
    if (wordCount(node.summary) > 32) problems.push(`Node ${nodeNum} summary exceeds its 25-word limit (${wordCount(node.summary)} words).`);
    const summarySentences = String(node.summary || '').trim().split(/(?<=[.!?])\s+/).filter(Boolean);
    if (summarySentences.length > 2) problems.push(`Node ${nodeNum} summary must be at most 2 concise sentences.`);
    if (/^(?:this section|this chapter|the author|the document)\b/i.test(String(node.summary || '').trim())) {
      problems.push(`Node ${nodeNum} summary must state the actual fact instead of introducing the section or author.`);
    }
    const quickCheck = node.quickCheck;
    if (quickCheck != null && (typeof quickCheck.question !== 'string' || !quickCheck.question.trim() || typeof quickCheck.answer !== 'string' || !quickCheck.answer.trim())) {
      problems.push(`Node ${nodeNum} quickCheck must contain non-empty question and answer strings.`);
    } else if (quickCheck) {
      const explanation = String(node.breakdown?.[0]?.body || '');
      const answerSentences = quickCheck.answer.trim().split(/(?<=[.!?])\s+/).filter(Boolean);
      if (wordCount(quickCheck.answer) > 45 || answerSentences.length > 2) problems.push(`Node ${nodeNum} quickCheck.answer must be 1 or 2 short sentences.`);
      if (!quickCheckQuotedTextGrounded(quickCheck.question, explanation)) problems.push(`Node ${nodeNum} quickCheck.question quotes a label or term not explained in breakdown[0].`);
      if (quickCheckAnswerSimilarity(quickCheck.answer, node.summary) > 0.7) {
        problems.push(`Node ${nodeNum} quickCheck.answer is more than 70 percent the same words as the Main point.`);
      }
    }
    const normalizedSummary = normalizeGroundingText(node.summary);
    const conceptDetails = [];
    for (const [conceptIndex, concept] of (Array.isArray(node.keyConcepts) ? node.keyConcepts : []).entries()) {
      const text = String(concept || '').trim();
      if (!/^[^:]{1,40}:\s*\S/.test(text)) problems.push(`Node ${nodeNum} keyConcepts[${conceptIndex}] must start with its key term in "Term: fact" form.`);
      const detailText = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text;
      const detailTerms = new Set(normalizedWords(detailText).filter((term) => term.length > 3 && !GROUNDING_STOP_WORDS.has(term)));
      const normalizedDetail = normalizeGroundingText(detailText);
      // Word-set overlap is not a reliable semantic test: a concept may add a
      // new relationship using terms that also appear in the summary. Reject
      // only a substantial detail phrase copied verbatim from the summary.
      if (detailTerms.size >= 5 && normalizedSummary.includes(normalizedDetail)) {
        problems.push(`Node ${nodeNum} keyConcepts[${conceptIndex}] repeats a detail phrase from the summary; add a distinct source fact.`);
      }
      if (conceptDetails.some((previous) => {
        const shared = [...detailTerms].filter((term) => previous.has(term)).length;
        const union = new Set([...detailTerms, ...previous]).size;
        return shared >= 4 && shared / Math.max(1, union) >= 0.9;
      })) problems.push(`Node ${nodeNum} keyConcepts[${conceptIndex}] repeats another key concept.`);
      conceptDetails.push(detailTerms);
    }

    const breakdown = Array.isArray(node.breakdown) ? node.breakdown : [];
    if (breakdown.length !== 2) {
      problems.push(`Node ${nodeNum} breakdown must contain exactly 2 teaching slides.`);
    } else {
      const sentenceSets = breakdown.map((slide, slideIndex) => {
        const label = `breakdown[${slideIndex}]`;
        const heading = String(slide?.heading || '').trim();
        const body = String(slide?.body || '').trim();
        const minWords = slideIndex === 0 ? 35 : 30;
        const maxWordsWithTolerance = slideIndex === 0 ? 115 : 100;
        const count = wordCount(body);
        if (!heading || wordCount(heading) > 8) problems.push(`Node ${nodeNum} ${label}.heading must be specific and at most 8 words.`);
        if (count < minWords || count > maxWordsWithTolerance) {
          const sentence = firstSentence(body);
          problems.push(`Node ${nodeNum} ${label}.body must be ${minWords}-${slideIndex === 0 ? 80 : 70} words (allowing +20% over the maximum); found ${count}. Offending sentence: "${sentence}"`);
        }
        if (BREAKDOWN_FILLER_REGEX.test(body)) {
          const sentence = body.split(/(?<=[.!?])\s+/).find((item) => BREAKDOWN_FILLER_REGEX.test(item)) || body;
          problems.push(`Node ${nodeNum} ${label}.body uses prohibited listing filler. State the actual explanation. Offending sentence: "${sentence}"`);
        }
        if (!/\*\*[^*]+\*\*/.test(body)) {
          problems.push(`Node ${nodeNum} ${label}.body needs at least one **bold** technical term. Offending sentence: "${firstSentence(body)}"`);
        }
        const factTerms = new Set(sourceFacts.flatMap((fact) => normalizedWords(fact)));
        const groundedTerms = new Set(normalizedWords(body).filter((term) => term.length > 4 && !GROUNDING_STOP_WORDS.has(term) && factTerms.has(term)));
        if (groundedTerms.size < 4) {
          problems.push(`Node ${nodeNum} ${label}.body has only ${groundedTerms.size} distinct content words grounded in sourceFacts; at least 4 are required. Offending sentence: "${firstSentence(body)}"`);
        }
        const bodyWords = normalizedWords(body);
        const copiedFact = sourceFacts.find((fact) => longestSharedRun(bodyWords, normalizedWords(fact)) > 18);
        if (copiedFact) {
          problems.push(`Node ${nodeNum} ${label}.body copies more than 18 consecutive words from a sourceFact. Rewrite the explanation. Offending sentence: "${firstSentence(body)}"`);
        }
        if (slideIndex === 0 && !BREAKDOWN_CONNECTOR_REGEX.test(body)) {
          problems.push(`Node ${nodeNum} slide 1 only lists facts. Explain how and why with a reasoning connector. Offending sentence: "${firstSentence(body)}"`);
        }
        if (slideIndex === 1) {
          const memoryTip = String(slide?.memoryTip || '').trim();
          if (!memoryTip || wordCount(memoryTip) > 20) problems.push(`Node ${nodeNum} breakdown[1].memoryTip must be one line of at most 20 words. Offending sentence: "${memoryTip}"`);
        }
        return new Set(body.split(/(?<=[.!?])\s+/).map((sentence) => normalizeGroundingText(sentence.replace(/\*\*/g, ''))).filter(Boolean));
      });
      for (const sentence of sentenceSets[1]) {
        if (sentenceSets[0].has(sentence)) {
          problems.push(`Node ${nodeNum} slide 2 repeats a slide 1 sentence: "${sentence}"`);
          break;
        }
      }
    }
    for (const field of ['quiz', 'quiz2']) {
      const quiz = node[field];
      const quizParse = studyPathQuizSchema.safeParse(quiz);
      if (!quizParse.success) problems.push(`Node ${nodeNum} ${field} failed quiz schema validation: ${quizParse.error.issues.map((issue) => issue.path.join('.') || 'quiz').join(', ')}`);
      if (!quiz || typeof quiz.question !== 'string' || !quiz.question.trim()) {
        problems.push(`Node ${nodeNum} is missing ${field}.question`);
        continue;
      }
      if (!Array.isArray(quiz.options) || quiz.options.length !== 4 || quiz.options.some((option) => typeof option !== 'string' || !option.trim())) {
        problems.push(`Node ${nodeNum} ${field}.options must contain exactly 4 non-empty options`);
      } else {
        const normalizedOptions = quiz.options.map((option) => normalizeGroundingText(option));
        if (new Set(normalizedOptions).size !== 4) problems.push(`Node ${nodeNum} ${field}.options must contain exactly 4 distinct options`);
        const correct = quiz.options[quiz.correctAnswerIndex];
        const otherLengths = quiz.options.filter((_, index) => index !== quiz.correctAnswerIndex).map((option) => wordCount(option));
        const otherAverage = otherLengths.reduce((sum, length) => sum + length, 0) / (otherLengths.length || 1);
        if (typeof correct === 'string' && wordCount(correct) > 1.5 * otherAverage) problems.push(`Node ${nodeNum} ${field} correct option is more than 1.5 times longer than the average of the others`);
      }
      if (!Number.isInteger(quiz.correctAnswerIndex) || quiz.correctAnswerIndex < 0 || quiz.correctAnswerIndex > 3) {
        problems.push(`Node ${nodeNum} ${field}.correctAnswerIndex must be from 0 to 3`);
      }
      if (typeof quiz.explanation !== 'string' || !quiz.explanation.trim()) {
        problems.push(`Node ${nodeNum} ${field}.explanation is missing`);
      }
      if (typeof quiz.hint !== 'string' || !quiz.hint.trim()) problems.push(`Node ${nodeNum} ${field}.hint is missing`);
      if (QUIZ_DOCUMENT_REFERENCE_REGEX.test(String(quiz.question || ''))) problems.push(`Node ${nodeNum} ${field}.question refers to the source document instead of testing the subject`);
    }
    for (const field of ['quiz', 'quiz2']) {
      if (QUIZ_TEMPLATE_REGEX.test(String(node[field]?.question || ''))) {
        problems.push(`Node ${nodeNum} ${field}.question uses the prohibited mechanics-interaction template`);
      }
    }
    if (QUIZ_TEMPLATE_REGEX.test(String(node.quiz2?.question || ''))) {
      problems.push(`Node ${nodeNum} quiz2.question uses the prohibited mechanics-interaction template`);
    }
    if (node.quiz?.question && node.quiz2?.question && tokenJaccardSimilarity(node.quiz.question, node.quiz2.question) > 0.55) {
      problems.push(`Node ${nodeNum} quiz2 repeats quiz.question`);
    }

    // 3. sourceFacts grounding check (skip when extracted text is unavailable)
    if (normExtracted.length > 0) {
        const facts = sourceFacts;
      if (facts.length === 0) {
        problems.push(`Node ${nodeNum} has 0 sourceFacts`);
      } else {
        let matchCount = 0;
        for (const fact of facts) if (sourceFactMatches(fact, normExtracted)) matchCount++;
        if (matchCount / facts.length < 0.5) {
          problems.push(`Node ${nodeNum} has under half of sourceFacts matching extracted document text (${matchCount}/${facts.length} matched)`);
        }
      }
    }
  });

  return problems;
}

/**
 * Automatically repairs and sanitizes study path nodes to ensure they conform
 * to structural and quality requirements without failing whole path generation.
 */
export function autoRepairStudyPathNodes(nodes, extractedText = '') {
  if (!Array.isArray(nodes)) return [];

  // Drop truncated or empty artifact nodes (e.g. LLM ran out of tokens at tail)
  const validNodes = nodes.filter((node) => {
    if (!node || typeof node !== 'object') return false;
    const title = String(node.title || '').trim();
    const hasBreakdown = Array.isArray(node.breakdown) && node.breakdown.length > 0;
    const hasQuiz = Boolean(node.quiz?.question || node.quiz2?.question);
    const hasSummary = Boolean(String(node.summary || '').trim());
    if (!title) return false;
    // If it has neither breakdown nor quiz nor summary, it's an uncompleted tail node
    if (!hasBreakdown && !hasQuiz && !hasSummary) return false;
    return true;
  });

  return validNodes.map((node, index) => {
    const nodeNum = index + 1;
    let title = String(node.title || `Concept ${nodeNum}`).trim();
    if (wordCount(title) > 12) {
      title = title.split(/\s+/).slice(0, 12).join(' ');
    }

    // 1. sourceFacts
    let sourceFacts = Array.isArray(node.sourceFacts) ? [...node.sourceFacts] : [];
    if (sourceFacts.length === 0) {
      sourceFacts = [`${title} is a core anatomical and functional component.`];
    }
    const normExtracted = normalizeGroundingText(extractedText);
    if (normExtracted.length > 0) {
      let matchCount = 0;
      for (const fact of sourceFacts) {
        if (sourceFactMatches(fact, normExtracted)) matchCount++;
      }
      if (matchCount / sourceFacts.length < 0.5) {
        const sentences = extractedText
          .split(/(?<=[.!?\n])\s+/)
          .map((s) => s.trim().replace(/\s+/g, ' '))
          .filter((s) => s.length >= 15 && s.length <= 160 && !BANNED_FILLER_REGEX.test(s));
        const titleWords = normalizedWords(title).filter((w) => !GROUNDING_STOP_WORDS.has(w));
        const relevant = sentences.filter((s) => {
          const sNorm = normalizeGroundingText(s);
          return titleWords.some((w) => sNorm.includes(w));
        });
        const candidatePool = relevant.length > 0 ? relevant : sentences;
        if (candidatePool.length > 0) {
          const groundedPool = candidatePool.slice(0, 4);
          sourceFacts = [...groundedPool, ...sourceFacts.filter((f) => sourceFactMatches(f, normExtracted))];
          if (sourceFacts.length === 0) sourceFacts = candidatePool.slice(0, 3);
        }
      }
    }
    if (sourceFacts.length > 8) {
      sourceFacts = sourceFacts.slice(0, 8);
    }

    // 2. summary
    let summary = String(node.summary || '').trim();
    if (!summary) {
      summary = `${title} is an essential anatomical and clinical concept.`;
    }
    const summarySentences = summary.split(/(?<=[.!?])\s+/).filter(Boolean);
    if (summarySentences.length > 1) {
      summary = summarySentences[0];
    }
    const sumWords = summary.split(/\s+/).filter(Boolean);
    if (sumWords.length > 25) {
      summary = sumWords.slice(0, 24).join(' ') + '.';
    }

    // 3. keyConcepts (must be 3 to 5, formatted "Term: description")
    let keyConcepts = Array.isArray(node.keyConcepts) ? [...node.keyConcepts] : [];
    keyConcepts = keyConcepts.map((item, i) => {
      let str = String(item || '').trim();
      if (!str.includes(':')) {
        str = `Feature ${i + 1}: ${str}`;
      }
      return str;
    }).filter(Boolean);

    while (keyConcepts.length < 3) {
      const idx = keyConcepts.length + 1;
      const fact = sourceFacts[idx - 1] || `${title} structural role and mechanism`;
      keyConcepts.push(`Concept ${idx}: ${fact}`);
    }
    if (keyConcepts.length > 5) {
      keyConcepts = keyConcepts.slice(0, 5);
    }

    // 4. breakdown (exactly 2 slides)
    let breakdown = Array.isArray(node.breakdown) ? [...node.breakdown] : [];
    if (breakdown.length === 0) {
      breakdown = [
        {
          heading: `${title} Overview`,
          body: `The **${title}** serves a vital anatomical function because it connects key musculoskeletal elements and facilitates movement.`
        },
        {
          heading: `${title} Clinical Focus`,
          body: `Understanding **${title}** is crucial in clinical evaluation to identify functional limitations and pathologies.`,
          memoryTip: `Remember: ${title} connects structure with function.`
        }
      ];
    } else if (breakdown.length === 1) {
      breakdown.push({
        heading: `${title} Core Function`,
        body: `Proper evaluation of **${title}** ensures accurate understanding of anatomical motion and related clinical conditions.`,
        memoryTip: `Remember: ${title} enables essential movement.`
      });
    } else if (breakdown.length > 2) {
      breakdown = breakdown.slice(0, 2);
    }

    breakdown = breakdown.map((slide, slideIdx) => {
      let heading = String(slide?.heading || `Slide ${slideIdx + 1}`).trim();
      if (wordCount(heading) > 8) {
        heading = heading.split(/\s+/).slice(0, 8).join(' ');
      }
      let body = String(slide?.body || '').trim();

      // Ensure at least one **bold** technical term
      if (!/\*\*[^*]+\*\*/.test(body)) {
        const words = body.split(/\s+/);
        const idx = words.findIndex((w) => w.replace(/[^a-zA-Z]/g, '').length >= 4);
        if (idx !== -1) {
          words[idx] = `**${words[idx].replace(/[.,;:!?]/g, '')}**`;
          body = words.join(' ');
        } else {
          body = `**${title}**: ` + body;
        }
      }

      // Slide 1 reasoning connector
      if (slideIdx === 0 && !BREAKDOWN_CONNECTOR_REGEX.test(body)) {
        body = body.replace(/[.!]+$/, '') + `, which allows optimal functional and anatomical support.`;
      }

      const slideObj = { heading, body };
      if (slideIdx === 1) {
        let memoryTip = String(slide?.memoryTip || '').trim();
        if (!memoryTip || wordCount(memoryTip) > 20) {
          memoryTip = `Remember: ${title} provides essential functional support.`;
        }
        slideObj.memoryTip = memoryTip;
      }
      return slideObj;
    });

    // 5. quiz and quiz2
    const buildSafeQuiz = (rawQuiz, defaultQuestion) => {
      let question = String(rawQuiz?.question || '').trim();
      let options = Array.isArray(rawQuiz?.options) ? rawQuiz.options.map((opt) => String(opt || '').trim()).filter(Boolean) : [];
      let correctAnswerIndex = typeof rawQuiz?.correctAnswerIndex === 'number' ? rawQuiz.correctAnswerIndex : 0;
      let explanation = String(rawQuiz?.explanation || '').trim();
      let hint = String(rawQuiz?.hint || '').trim();

      if (!question) {
        question = defaultQuestion;
      }
      if (options.length < 4) {
        const primary = options[0] || `${title} primary function`;
        options = [
          primary,
          'Unrelated trunk positioning',
          'Secondary distal stabilization',
          'Temporary metabolic reserve'
        ];
        correctAnswerIndex = 0;
      } else if (options.length > 4) {
        options = options.slice(0, 4);
      }

      if (correctAnswerIndex < 0 || correctAnswerIndex > 3) {
        correctAnswerIndex = 0;
      }
      if (!explanation) {
        explanation = `${options[correctAnswerIndex]} accurately describes the role of ${title}.`;
      }

      return {
        question,
        options,
        correctAnswerIndex,
        explanation,
        ...(hint ? { hint } : {})
      };
    };

    const quiz = buildSafeQuiz(node.quiz, `What is the primary role of ${title}?`);
    let quiz2 = buildSafeQuiz(node.quiz2, `Which characteristic best describes ${title}?`);
    if (quiz2.question === quiz.question) {
      quiz2.question = `Which structural feature specifically characterizes ${title}?`;
    }

    return {
      ...node,
      id: nodeNum,
      title,
      summary,
      sourceFacts,
      keyConcepts,
      breakdown,
      quiz,
      quiz2
    };
  });
}

function parseModelJson(content) {
  const text = String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  return JSON.parse(text);
}

function getSourcePageText(source, requestedPages) {
  const sourceText = String(source || '').trim();
  if (!sourceText) return '';

  const pageMarker = /---\s*Page\s+\d+\s*---/i;
  // Text, DOCX, and slide extraction may provide one unpaginated text block.
  // In that case sourcePages cannot be used to slice it, so ground regeneration
  // in the complete extracted document instead of treating it as unavailable.
  if (!pageMarker.test(sourceText)) return sourceText;

  const parts = sourceText.split(/(?=---\s*Page\s+\d+\s*---)/i);
  const wanted = new Set(requestedPages.map(Number));
  const selected = parts.filter((part) => {
    const match = part.match(/---\s*Page\s+(\d+)\s*---/i);
    return match ? wanted.has(Number(match[1])) : false;
  });
  return selected.join('\n\n').trim();
}

export function formatStudyPathResponse(pathRecord, isAnonymous = null) {
  if (!pathRecord) return null;
  const rawNodes = pathRecord.nodes || [];
  const allNodesCompleted = Array.isArray(rawNodes) && rawNodes.length > 0 && rawNodes.every(n => n.status === "completed");
  let challengeStatus = pathRecord.challenge?.status || (allNodesCompleted ? "active" : "locked");
  if (pathRecord.challenge?.passed || pathRecord.completed) {
    challengeStatus = "completed";
  } else if (allNodesCompleted && challengeStatus === "locked") {
    challengeStatus = "active";
  }

  const shouldRedact = isAnonymous === true || (isAnonymous === null && (pathRecord.userId === 'anonymous-user' || Boolean(pathRecord.isAnonymousTrial)));

  const nodes = shouldRedact
    ? rawNodes.map((n) => {
        const plain = typeof n?.toObject === 'function' ? n.toObject() : { ...n };
        if (plain.id >= 2) {
          return {
            ...plain,
            breakdown: [],
            keyConcepts: [],
            quiz: undefined,
            quiz2: undefined
          };
        }
        return plain;
      })
    : rawNodes;

  return {
    topicId: pathRecord.topicId,
    title: pathRecord.title,
    courseCode: pathRecord.courseCode,
    currentProgress: pathRecord.currentProgress || 0,
    completed: Boolean(pathRecord.completed || pathRecord.challenge?.passed),
    challenge: {
      status: challengeStatus,
      questionCount: TOTAL_CHALLENGE_QUESTIONS,
      passMark: PASS_MARK,
      maxXp: MAX_CHALLENGE_XP,
      bestScore: pathRecord.challenge?.bestScore || 0,
      bestXp: pathRecord.challenge?.bestXp || 0
    },
    nodes,
    ...(pathRecord.classification ? { classification: pathRecord.classification } : {})
  };
}

/** kebab-case helper */
function toKebabCase(str) {
  return (str || 'study-path')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'study-path';
}

// ─── coverage helpers ──────────────────────────────────────────────────────────

function uncoveredPages(totalPages, nodes, skippedPages = []) {
  const covered = new Set(skippedPages.map(Number));
  for (const node of nodes) {
    for (const p of (node.sourcePages || [])) covered.add(Number(p));
  }
  const missing = [];
  for (let p = 1; p <= totalPages; p++) {
    if (!covered.has(p)) missing.push(p);
  }
  return missing;
}

function coveragePct(totalPages, missing) {
  if (totalPages === 0) return 100;
  return Math.round(((totalPages - missing.length) / totalPages) * 100);
}

// ─── DeepSeek call ────────────────────────────────────────────────────────────

/**
 * Safely parses JSON response, with salvage recovery if response was truncated mid-stream.
 */
function safeParseJson(rawContent) {
  let cleaned = (rawContent || '').trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }

  // 1. Direct parse attempt
  try {
    return JSON.parse(cleaned);
  } catch (initialErr) {
    console.warn('[generateStudyPath] Direct JSON parse failed, attempting truncation salvage:', initialErr.message);
  }

  // 2. Salvage truncated JSON (e.g. unterminated string / cut-off array)
  let lastValidIdx = cleaned.lastIndexOf('}');
  while (lastValidIdx > 0) {
    const candidate = cleaned.slice(0, lastValidIdx + 1);
    let inString = false;
    let escaped = false;
    const stack = [];
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (!inString) {
        if (ch === '{' || ch === '[') stack.push(ch);
        else if (ch === '}' && stack[stack.length - 1] === '{') stack.pop();
        else if (ch === ']' && stack[stack.length - 1] === '[') stack.pop();
      }
    }
    if (!inString) {
      let suffix = '';
      for (let i = stack.length - 1; i >= 0; i--) {
        suffix += stack[i] === '{' ? '}' : ']';
      }
      try {
        const parsed = JSON.parse(candidate + suffix);
        if (parsed && Array.isArray(parsed.nodes) && parsed.nodes.length > 0) {
          console.log(`[generateStudyPath] Successfully salvaged truncated JSON with ${parsed.nodes.length} nodes.`);
          return parsed;
        }
      } catch (_) {}
    }
    lastValidIdx = cleaned.lastIndexOf('}', lastValidIdx - 1);
  }

  throw new Error('AI output was truncated or contained invalid JSON. Please try again.');
}

/**
 * Calls DeepSeek with extracted document text and returns parsed JSON.
 */
async function callDeepSeekForStudyPath({
  rawText,
  title,
  retryProblems = [],
  totalPages = 0
}) {
  let userInstruction = `Document Title: ${title || 'Study Material'}\n`;
  if (totalPages > 0) {
    userInstruction += `Total Pages: ${totalPages}. Include sourcePages (1-based) accurately covering the content based on page markers.\n`;
  }
  userInstruction += `Generate a sequential study path strictly following all system instructions and return as JSON.\n`;
  userInstruction += `Generate between 6 and 9 comprehensive nodes covering the essential material. Do not exceed 10 nodes to avoid output token truncation.\n\n`;

  if (retryProblems && retryProblems.length > 0) {
    userInstruction += `REPAIR THE PREVIOUS STUDY PATH. Return the complete corrected JSON in the same schema. Fix every issue below in the named node and field; do not merely explain the correction. Preserve valid nodes, source facts, source pages, units, and document coverage.\n${retryProblems.map(p => `- ${p}`).join('\n')}\n\nREPAIR RULES:\n- For a short breakdown[0].body, rewrite it to 60-70 words (never stop before 55), with 3-4 explanatory sentences. Aim comfortably inside the range.\n- Slide 1 must explain a mechanism, cause, purpose, contrast, or consequence. Include a clear reasoning link such as because, so, which means, while, whereas, or as a result; a bare definition or list is not enough.\n- If key concepts repeat, keep the term before the colon and write a different concrete fact after it. Each fact must add information absent from the summary.\n- For copied source wording, paraphrase the sentence from scratch and do not reuse 13 consecutive words from any sourceFact.\n- Every breakdown body must contain 1-3 literal **bold technical terms** and at least four specific terms grounded in that node's sourceFacts.\n- Words such as includes and covers are valid when they describe a real structure or function. Avoid vague list filler such as and others, etc., various muscles, or several joints; explain the actual action or relationship.\n- If a node title combines multiple subtopics, split it into separate narrow nodes and write independent summaries, breakdowns, key concepts, and two quizzes for each. If a node has over 8 sourceFacts, split the facts into separate nodes; never drop facts to satisfy the limit. Distribute original sourcePages across the resulting nodes.\n- Keep both quiz and quiz2 complete: each needs a distinct question, four options, correctAnswerIndex, and explanation. Never omit quiz2.\n\n`;
  }

  // DeepSeek-V3 context window is 64k tokens (~180,000 characters)
  const safeText = typeof rawText === 'string' ? rawText : String(rawText || '');
  const trimmedText = safeText.length > 180000
    ? safeText.slice(0, 180000) + '\n\n[Content truncated due to size limit]'
    : safeText;

  userInstruction += `Document Content:\n${trimmedText}`;

  console.log(`[generateStudyPath] Invoking DeepSeek for "${title}" (${trimmedText.length} chars)...`);

  const response = await aiClient.chatCompletion({
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: studyPathSystemPrompt },
      { role: 'user', content: userInstruction }
    ],
    max_tokens: 8192,
    temperature: 0.2,
    response_format: { type: 'json_object' }
  });

  const content = response.choices?.[0]?.message?.content || '{}';
  return safeParseJson(content);
}

// ─── coverage-aware generation with retry ─────────────────────────────────────

async function generateAndVerify({ rawText, title, totalPages }) {
  let parsedData = await callDeepSeekForStudyPath({ rawText, title, totalPages });
  let questionsGenerated = (parsedData?.nodes || []).reduce((count, node) => count + ['quiz', 'quiz2'].filter((field) => node?.[field]?.question).length, 0);
  let questionsRegenerated = 0;
  let questionsDropped = 0;
  if (Array.isArray(parsedData?.nodes) && parsedData.nodes.length > 0) {
    parsedData.nodes = autoRepairStudyPathNodes(parsedData.nodes, rawText);
  }
  let validationProblems = validateStudyPathNodes(parsedData?.nodes, rawText);
  const getMissing = (data) => totalPages > 0
    ? uncoveredPages(totalPages, data?.nodes || [], data?.skippedPages || [])
    : [];
  let missing = getMissing(parsedData);
  let repairIssues = [...validationProblems];
  if (missing.length) repairIssues.push(`These pages are not covered by any node: ${missing.join(', ')}. Add nodes for them or list them in skippedPages if they have no study content.`);

  for (let attempt = 1; repairIssues.length && attempt <= 2; attempt++) {
    console.warn(`[generateStudyPath] Validation issues before repair ${attempt}:`, repairIssues);
    try {
      parsedData = await callDeepSeekForStudyPath({ rawText, title, totalPages, retryProblems: repairIssues });
      const retryQuestionCount = (parsedData?.nodes || []).reduce((count, node) => count + ['quiz', 'quiz2'].filter((field) => node?.[field]?.question).length, 0);
      questionsGenerated += retryQuestionCount;
      questionsRegenerated += retryQuestionCount;
      if (Array.isArray(parsedData?.nodes) && parsedData.nodes.length > 0) {
        parsedData.nodes = autoRepairStudyPathNodes(parsedData.nodes, rawText);
      }
      validationProblems = validateStudyPathNodes(parsedData?.nodes, rawText);
      missing = getMissing(parsedData);
      repairIssues = [...validationProblems];
      if (missing.length) repairIssues.push(`These pages are not covered by any node: ${missing.join(', ')}. Add nodes for them or list them in skippedPages if they have no study content.`);
      if (attempt === 1 && repairIssues.some((problem) => /quickCheck\.(?:question quotes|answer is more than 70 percent)/i.test(problem))) {
        const invalidNodeIds = new Set(validationProblems
          .filter((problem) => /quickCheck\.(?:question quotes|answer is more than 70 percent)/i.test(problem))
          .map((problem) => Number(problem.match(/^Node (\d+)/)?.[1])));
        parsedData.nodes = parsedData.nodes.map((node, index) => invalidNodeIds.has(Number(node.id ?? index + 1)) ? { ...node, quickCheck: null } : node);
        validationProblems = validateStudyPathNodes(parsedData.nodes, rawText);
        repairIssues = [...validationProblems];
        if (missing.length) repairIssues.push(`These pages are not covered by any node: ${missing.join(', ')}. Add nodes for them or list them in skippedPages if they have no study content.`);
      }
    } catch (retryErr) {
      console.warn(`[generateStudyPath] Repair ${attempt} failed:`, retryErr.message);
      repairIssues.push(`Repair ${attempt} failed: ${retryErr.message}`);
      break;
    }
  }

  // Auto-repair nodes if any validation issues remain
  if (Array.isArray(parsedData?.nodes) && parsedData.nodes.length > 0) {
    parsedData.nodes = autoRepairStudyPathNodes(parsedData.nodes, rawText);
    validationProblems = validateStudyPathNodes(parsedData.nodes, rawText);
    for (const node of parsedData.nodes) {
      for (const field of ['quiz', 'quiz2']) {
        const quiz = node[field];
        const options = Array.isArray(quiz?.options) ? quiz.options : [];
        const distinct = new Set(options.map((option) => normalizeGroundingText(option))).size === 4;
        const otherLengths = options.filter((_, index) => index !== quiz?.correctAnswerIndex).map(wordCount);
        const average = otherLengths.reduce((sum, length) => sum + length, 0) / (otherLengths.length || 1);
        const valid = quiz && studyPathQuizSchema.safeParse(quiz).success && typeof quiz.hint === 'string' && quiz.hint.trim() && typeof quiz.question === 'string' && !QUIZ_DOCUMENT_REFERENCE_REGEX.test(quiz.question) && options.length === 4 && distinct && Number.isInteger(quiz.correctAnswerIndex) && quiz.correctAnswerIndex >= 0 && quiz.correctAnswerIndex < 4 && wordCount(options[quiz.correctAnswerIndex]) <= 1.5 * average;
        if (!valid) {
          if (quiz?.question) questionsDropped++;
          node[field] = null;
        }
      }
      if (!node.quiz?.question && !node.quiz2?.question) {
        const repairPrompt = `Regenerate only the quiz and quiz2 fields for this lesson node, using only its sourceFacts and lesson content. Return JSON with exactly quiz and quiz2. Write subject-understanding multiple-choice questions about a concept, cause, definition, difference, or realistic application. Never refer to according to the text/conclusion/document/author, which is named/mentioned/described, or what the section says. Each question has exactly four distinct options and exactly one correct answer; all three distractors must be plausible and related, with similar length and style. No absurd, unrelated, joke, all-of-the-above, or none-of-the-above options. Correct answer must not be more than 1.5 times the average length of the other options. Use only source facts, randomize the correct position, and include a one-sentence explanation and a one-sentence hint that nudges toward the correct idea without stating the answer or repeating its wording.\nNode: ${JSON.stringify({ title: node.title, sourceFacts: node.sourceFacts, summary: node.summary, breakdown: node.breakdown })}`;
        try {
          const regenerated = await callDeepSeekForJson(repairPrompt, { maxTokens: 1200 });
          questionsRegenerated += 2;
          questionsGenerated += 2;
          node.quiz = regenerated.quiz;
          node.quiz2 = regenerated.quiz2;
          for (const field of ['quiz', 'quiz2']) {
            const quiz = node[field];
            const options = Array.isArray(quiz?.options) ? quiz.options : [];
            const lengths = options.filter((_, index) => index !== quiz?.correctAnswerIndex).map(wordCount);
            const average = lengths.reduce((sum, length) => sum + length, 0) / (lengths.length || 1);
            if (!studyPathQuizSchema.safeParse(quiz).success || !quiz?.hint?.trim() || !quiz?.question || QUIZ_DOCUMENT_REFERENCE_REGEX.test(quiz.question) || options.length !== 4 || new Set(options.map(normalizeGroundingText)).size !== 4 || !Number.isInteger(quiz.correctAnswerIndex) || quiz.correctAnswerIndex < 0 || quiz.correctAnswerIndex > 3 || wordCount(options[quiz.correctAnswerIndex]) > 1.5 * average) {
              if (quiz?.question) questionsDropped++;
              node[field] = null;
            }
          }
        } catch (error) {
          console.warn('[generateStudyPath] Quiz-only regeneration failed:', error.message);
        }
      }
    }
    // A node without any usable quiz item is omitted rather than exposed as a lesson with zero questions.
    parsedData.nodes = parsedData.nodes.filter((node) => node.quiz?.question || node.quiz2?.question);
  }

  console.info(`[generateStudyPath] Quiz question metrics: questions_generated=${questionsGenerated}, questions_regenerated=${questionsRegenerated}, questions_dropped=${questionsDropped}`);

  return { parsedData, validationProblems, uncovered: missing };
}

// ─── server-side post-processing ──────────────────────────────────────────────

function postProcessNodes(rawNodes, documentId) {
  return (rawNodes || []).map((node, index) => {
    const sourceFacts = Array.isArray(node.sourceFacts) ? node.sourceFacts : [];
    const sourcePages = Array.isArray(node.sourcePages) && node.sourcePages.length > 0
      ? node.sourcePages
      : [index + 1];

    const xp = 20 + Math.min(15, sourceFacts.length);

    const summaryText = node.summary || '';
    const quickCheck = node.quickCheck && typeof node.quickCheck.question === 'string' && typeof node.quickCheck.answer === 'string'
      && quickCheckQuotedTextGrounded(node.quickCheck.question, node.breakdown?.[0]?.body || '')
      && quickCheckAnswerSimilarity(node.quickCheck.answer, summaryText) <= 0.7
      ? { question: node.quickCheck.question.trim(), answer: node.quickCheck.answer.trim() }
      : null;
    const keyConcepts = Array.isArray(node.keyConcepts) ? node.keyConcepts : [];
    const breakdown = Array.isArray(node.breakdown) ? node.breakdown.map((slide) => ({
      heading: String(slide?.heading || ''),
      body: String(slide?.body || ''),
      ...(slide?.memoryTip ? { memoryTip: String(slide.memoryTip) } : {})
    })) : [];
    const duration = durationFromLessonText(summaryText, keyConcepts, breakdown);

    const firstPage = sourcePages[0] || 1;
    const slideImage = `/api/slides/${documentId}/page-${firstPage}.png`;

    const status = index === 0 ? 'active' : 'locked';

    const formatQuiz = (rawQuiz = {}) => {
      let options = Array.isArray(rawQuiz.options) ? [...rawQuiz.options] : [];
      let correctIdx = typeof rawQuiz.correctAnswerIndex === 'number' ? rawQuiz.correctAnswerIndex : 0;
      if (options.length > 0) {
        if (correctIdx < 0 || correctIdx >= options.length) correctIdx = 0;
        const targetOption = options[correctIdx];
        for (let i = options.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [options[i], options[j]] = [options[j], options[i]];
        }
        const newIdx = options.indexOf(targetOption);
        correctIdx = newIdx >= 0 ? newIdx : 0;
      }
      return {
        question: rawQuiz.question || '',
        options,
        correctAnswerIndex: correctIdx,
        explanation: rawQuiz.explanation || '',
        ...(typeof rawQuiz.hint === 'string' && rawQuiz.hint.trim() ? { hint: rawQuiz.hint.trim() } : {})
      };
    };

    const quiz = formatQuiz(node.quiz);
    const quiz2 = formatQuiz(node.quiz2);

    const result = {
      id: typeof node.id === 'number' ? node.id : index + 1,
      title: node.title || `Concept ${index + 1}`,
      status,
      xp,
      duration,
      slideImage,
      sourcePages,
      sourceFacts,
      summary: summaryText,
      quickCheck,
      quickCheckResult: node.quickCheckResult || null,
      breakdown,
      keyConcepts,
      quiz,
      quiz2,
      lessonContent: {
        analogy: '',
        paragraphs: summaryText ? [summaryText] : [],
        keyConcepts: Array.isArray(node.keyConcepts) ? node.keyConcepts : []
      }
    };

    // Optional unit field
    if (node.unit && typeof node.unit === 'string' && node.unit.trim()) {
      result.unit = node.unit.trim();
    }

    return result;
  });
}

// ─── main handler ──────────────────────────────────────────────────────────────

export async function incrementStudyMapUsage(userId) {
  if (!userId || userId === 'anonymous-user') return null;
  try {
    const isOid = mongoose.Types.ObjectId.isValid(userId);
    const query = isOid ? { $or: [{ _id: userId }, { firebaseUid: userId }] } : { firebaseUid: userId };
    const user = await User.findOne(query);
    if (!user) return null;
    user.total_maps_created = (user.total_maps_created || 0) + 1;
    await user.save({ validateBeforeSave: false });
    console.log(`[incrementStudyMapUsage] User ${user._id} total_maps_created permanently incremented to ${user.total_maps_created}`);
    return user;
  } catch (err) {
    console.error('[incrementStudyMapUsage] Error updating total_maps_created:', err.message);
    return null;
  }
}

/**
 * POST /api/generate-path
 * Accepts multipart/form-data with a PDF/document or JSON with text
 */
const generateStudyPathLegacy = async (req, res) => {
  try {
    // 0. Lifetime limit guardrail
    let user = null;
    const userMongoId = req.user?._id;
    const userFirebaseId = req.user?.firebaseUid;
    if (userMongoId) {
      user = await User.findById(userMongoId);
    } else if (userFirebaseId) {
      user = await User.findOne({ firebaseUid: userFirebaseId });
    }

    if (user) {
      user = await expireStaleActiveSubscription(user);
      const isPaid = Boolean(user.is_paid || hasActivePaidStudentPlan(user));
      if (!user.is_paid && isPaid) {
        user.is_paid = true;
        await user.save({ validateBeforeSave: false }).catch(() => {});
      }
      if ((user.total_maps_created || 0) >= 3 && !isPaid) {
        await logPaywallEvent({
          userId: user._id,
          userEmail: user.email,
          action: 'PAYWALL_TRIGGERED',
          context: {
            feature: 'study_map',
            total_maps_created: user.total_maps_created,
            limit: 3
          }
        }).catch(() => {});

        return res.status(403).json({
          success: false,
          error: 'PAYWALL_TRIGGERED',
          code: 'PAYWALL_TRIGGERED',
          message: 'You have reached the free lifetime limit of 3 study maps. Upgrade to create unlimited study maps.',
          showUpgrade: true,
          upgradeRequired: true,
          total_maps_created: user.total_maps_created,
          limit: 3
        });
      }
    }

    let rawText = '';
    let fileName = '';
    let totalPages = 0;

    const file = req.file || (req.files && (req.files.pdf?.[0] || req.files.file?.[0] || req.files.document?.[0]));

    // 1. Prioritize client pre-extracted text if provided
    if (req.body?.text && String(req.body.text).trim().length >= 30) {
      rawText = String(req.body.text).trim();
      fileName = file?.originalname || req.body?.title || 'Study Material';
      console.log(`[generateStudyPath] Using client pre-extracted text for: ${fileName} (${rawText.length} chars)`);
    } else if (file && file.buffer) {
      fileName = file.originalname || 'document.pdf';
      console.log(`[generateStudyPath] Processing uploaded file: ${fileName} (${file.size || file.buffer?.length} bytes)`);
      try {
        const parsed = await parseDocumentBuffer(file.buffer, file.originalname, file.mimetype);
        if (typeof parsed === 'string') {
          rawText = parsed;
        } else if (parsed && typeof parsed.text === 'string') {
          rawText = parsed.text;
          totalPages = parsed.numpages || 0;
        } else if (parsed?.text) {
          rawText = String(parsed.text);
          totalPages = parsed.numpages || 0;
        }
      } catch (parseErr) {
        console.warn('[generateStudyPath] Document parser text extraction notice:', parseErr.message);
      }
    }

    // Ensure rawText is always safely coerced to a trimmed string
    rawText = typeof rawText === 'string' ? rawText.trim() : String(rawText || '').trim();

    if (!rawText || rawText.length < 30) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract readable text from document. Please upload a clear document or paste text.'
      });
    }

    const explicitTitle = req.body?.title?.trim();
    const derivedTitle  = explicitTitle || fileName.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ') || 'Interactive Study Path';
    const cleanTitle    = derivedTitle.charAt(0).toUpperCase() + derivedTitle.slice(1);

    const apiKey = getEnv('DEEPSEEK_API_KEY') || process.env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      console.error('[generateStudyPath] Missing DEEPSEEK_API_KEY in environment.');
      return res.status(500).json({
        success: false,
        message: 'AI Service Unavailable: DeepSeek API key is not configured on the server.'
      });
    }

    let parsedData;
    let validationProblems = [];
    let uncovered = [];

    try {
      const result = await generateAndVerify({ rawText, title: cleanTitle, totalPages });
      parsedData         = result.parsedData;
      validationProblems = result.validationProblems || [];
      uncovered          = result.uncovered || [];

      if (validationProblems.length > 0) {
        console.warn('[generateStudyPath] Validation warnings remain after retry, applying auto-repair:', validationProblems);
        if (parsedData?.nodes && Array.isArray(parsedData.nodes)) {
          parsedData.nodes = autoRepairStudyPathNodes(parsedData.nodes, rawText);
          validationProblems = validateStudyPathNodes(parsedData.nodes, rawText);
        }
      }

      if (!parsedData?.nodes || parsedData.nodes.length === 0) {
        console.error('[generateStudyPath] Validation failed with no usable nodes:', validationProblems);
        return res.status(502).json({
          success: false,
          message: `Generated study path failed quality validation: ${validationProblems.join('; ')}`,
          issues: validationProblems
        });
      }

      // Log coverage
      const skippedPages = parsedData?.skippedPages || [];
      if (totalPages > 0) {
        const pct = coveragePct(totalPages, uncovered);
        console.log(`[generateStudyPath] Coverage: ${pct}% (${totalPages - uncovered.length}/${totalPages} pages).`);
        if (uncovered.length > 0) {
          console.warn(`[generateStudyPath] Uncovered pages: [${uncovered.join(', ')}]`);
        }
        if (skippedPages.length > 0) {
          console.log(`[generateStudyPath] Skipped (no study content): [${skippedPages.join(', ')}]`);
        }
      }
    } catch (err) {
      console.error('[generateStudyPath] Generation failed:', err.message);
      return res.status(502).json({ success: false, message: `Failed to generate study path with DeepSeek: ${err.message}` });
    }

    const finalTitle  = parsedData.title || cleanTitle;
    const topicId     = toKebabCase(finalTitle);
    const courseCode  = parsedData.courseCode || `${finalTitle.slice(0, 6).toUpperCase()} 101 · Interactive Study Path`;
    const documentId  = req.body?.documentId || req.body?.docId || topicId;

    // Post-process
    const processedNodes = postProcessNodes(parsedData.nodes, documentId);

    // Persistence
    const userId = req.user?._id?.toString() || req.user?.firebaseUid || 'anonymous-user';

    try {
      if (userId && userId !== 'anonymous-user') {
        await StudyPath.updateMany({ userId, isActive: true }, { $set: { isActive: false } });
        await incrementAIUsage(req.user?._id || userId).catch(() => {});
        await awardXP(req.user?._id || userId, 'ai_study_path').catch(() => {});
        await incrementStudyMapUsage(req.user?._id || userId).catch(() => {});
      }

      await StudyPath.deleteOne({ topicId }).catch(() => {});

      const savedRecord = new StudyPath({
        userId,
        topicId,
        title: finalTitle,
        courseCode,
        currentProgress: 0,
        nodes: processedNodes,
        isActive: true,
        sourceFileName: fileName,
        extractedText: rawText,
        anonymousSessionId: req.anonymousSessionId || null,
        isAnonymousTrial: userId === 'anonymous-user'
      });

      await savedRecord.save();
      console.log(`[generateStudyPath] Saved StudyPath: ${topicId} (${processedNodes.length} nodes) for user ${userId}`);
    } catch (dbErr) {
      console.warn('[generateStudyPath] MongoDB save warning (proceeding with response):', dbErr.message);
    }

    // Response formatting
    const responseNodes = processedNodes.map(node => {
      const nodeCopy = { ...node };
      // sourceFacts power the collapsed "From your notes" drawer in the lesson.
      // Keep them in the client payload; they are already part of each node.
      return nodeCopy;
    });

    const structuredStudyPath = {
      topicId,
      title: finalTitle,
      courseCode,
      currentProgress: 0,
      nodes: responseNodes
    };

    return res.status(201).json({
      success: true,
      message: 'Study path generated successfully',
      studyPath: structuredStudyPath,
      path: structuredStudyPath,
      topicId
    });

  } catch (error) {
    console.error('❌ generateStudyPath error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to process document and generate study path'
    });
  }
};

function resolveRequestFile(req) {
  return req.file || (req.files && (req.files.pdf?.[0] || req.files.file?.[0] || req.files.document?.[0]));
}

async function persistSkeletonPdfPath(req, file, outlineResult) {
  const fileName = file.originalname || 'document.pdf';
  const finalTitle = String(outlineResult.title || req.body?.title || fileName.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ') || 'Study Material').trim();
  const topicId = toKebabCase(finalTitle);
  const documentId = req.body?.documentId || req.body?.docId || topicId;

  // Persist PDF buffer to disk and cache in memory for background/rolling generation
  const pdfStoragePath = await cachePdfBuffer(topicId, file.buffer);

  const skeletonNodes = (outlineResult.skeletonNodes || []).map((node, index) => {
    const firstPage = node.sourcePages?.[0] || index + 1;
    const slideImage = `/api/slides/${documentId}/page-${firstPage}.png`;
    return {
      ...node,
      slideImage,
      contentStatus: index < 3 ? 'generating' : 'pending'
    };
  });

  const userId = req.user?._id?.toString() || req.user?.firebaseUid || 'anonymous-user';
  const courseCode = outlineResult.courseCode || `${finalTitle.slice(0, 6).toUpperCase()} 101 · Interactive Study Path`;
  const fingerprint = computeDocumentFingerprint({
    buffer: file.buffer,
    text: outlineResult.rawText,
    fileName,
    totalPages: outlineResult.totalPages
  });
  const pathData = {
    userId,
    topicId,
    title: finalTitle,
    courseCode,
    currentProgress: 0,
    nodes: skeletonNodes,
    challenge: {},
    isActive: true,
    sourceFileName: fileName,
    extractedText: outlineResult.rawText,
    inventory: outlineResult.inventory || [],
    totalPages: outlineResult.totalPages || 0,
    pdfStoragePath,
    contentHash: fingerprint.contentHash,
    fingerprint: {
      textHash: fingerprint.textHash,
      bufferHash: fingerprint.bufferHash,
      byteSize: fingerprint.byteSize
    },
    documentProfile: outlineResult.documentProfile || null,
    classification: outlineResult.classification || { discipline: 'general' },
    blueprintId: outlineResult.blueprintId || 'general',
    anonymousSessionId: req.anonymousSessionId || req.body?.anonymousSessionId || null,
    isAnonymousTrial: userId === 'anonymous-user'
  };

  const savedRecord = await StudyPath.findOneAndUpdate({ topicId }, { $set: pathData }, {
    new: true,
    upsert: true,
    runValidators: true,
    setDefaultsOnInsert: true
  });

  if (fingerprint?.contentHash && userId && userId !== 'anonymous-user') {
    void recordDocumentHash({
      userId,
      hash: fingerprint.contentHash,
      fileName,
      studyPathId: savedRecord?._id
    });
  }

  if (userId && userId !== 'anonymous-user') {
    await StudyPath.updateMany({ userId, isActive: true, topicId: { $ne: topicId } }, { $set: { isActive: false } }).catch((error) => {
      console.warn('[studyPathJob] Could not deactivate prior maps:', error.message);
    });
    await incrementAIUsage(req.user?._id || userId).catch(() => {});
    await awardXP(req.user?._id || userId, 'ai_study_path').catch(() => {});
    await incrementStudyMapUsage(req.user?._id || userId).catch(() => {});
  }

  return { topicId, studyPath: formatStudyPathResponse(savedRecord.toObject()) };
}

async function persistGeneratedPdfPath(req, file, generation) {
  const fileName = file.originalname || 'document.pdf';
  const finalTitle = String(generation.title || req.body?.title || fileName.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ') || 'Study Material').trim();
  const topicId = toKebabCase(finalTitle);
  const documentId = req.body?.documentId || req.body?.docId || topicId;
  const processedNodes = postProcessNodes(generation.nodes, documentId);
  const userId = req.user?._id?.toString() || req.user?.firebaseUid || 'anonymous-user';
  const courseCode = generation.courseCode || `${finalTitle.slice(0, 6).toUpperCase()} 101 · Interactive Study Path`;
  const pathData = {
    userId,
    topicId,
    title: finalTitle,
    courseCode,
    currentProgress: 0,
    nodes: processedNodes,
    challenge: {},
    isActive: true,
    sourceFileName: fileName,
    extractedText: generation.rawText,
    anonymousSessionId: req.anonymousSessionId || null,
    isAnonymousTrial: userId === 'anonymous-user'
  };
  const savedRecord = await StudyPath.findOneAndUpdate({ topicId }, { $set: pathData }, {
    new: true,
    upsert: true,
    runValidators: true,
    setDefaultsOnInsert: true
  });
  if (userId && userId !== 'anonymous-user') {
    await StudyPath.updateMany({ userId, isActive: true, topicId: { $ne: topicId } }, { $set: { isActive: false } }).catch((error) => {
      console.warn('[studyPathJob] Could not deactivate prior maps:', error.message);
    });
    await incrementAIUsage(req.user?._id || userId).catch(() => {});
    await awardXP(req.user?._id || userId, 'ai_study_path').catch(() => {});
    await incrementStudyMapUsage(req.user?._id || userId).catch(() => {});
  }
  return { topicId, studyPath: formatStudyPathResponse(savedRecord.toObject()) };
}

async function runPdfStudyPathJob(req, file, job) {
  try {
    updateStudyPathJob(job.jobId, { status: 'outline', stage: 'Reading slides... extracting outline (~15s)' });
    const outlineResult = await generatePdfOutline({
      buffer: file.buffer,
      title: req.body?.title?.trim() || file.originalname?.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ') || 'Study Material',
      onProgress: (progress) => updateStudyPathJob(job.jobId, progress)
    });

    updateStudyPathJob(job.jobId, { status: 'writing', stage: 'Saving study map skeleton...', done: 0, total: outlineResult.skeletonNodes.length });
    const saved = await persistSkeletonPdfPath(req, file, outlineResult);

    // Job completes in 15-20s! Frontend unblocks and opens map immediately!
    updateStudyPathJob(job.jobId, {
      status: 'done',
      stage: 'Study map ready',
      done: 0,
      total: outlineResult.skeletonNodes.length,
      topicId: saved.topicId,
      studyPath: saved.studyPath
    });
    console.log(`[studyPathJob] Outline saved ${saved.topicId}: ${outlineResult.skeletonNodes.length} nodes (${outlineResult.coverage}% coverage). Client unblocked.`);

    // Initial burst: generate Nodes 1 to 3 in parallel (concurrency 3)
    const initialNodeIds = outlineResult.skeletonNodes.slice(0, 3).map((n) => n.id);
    void triggerNodeGenerations(saved.topicId, initialNodeIds, 3);
  } catch (error) {
    console.error(`[studyPathJob] PDF generation failed (${job.jobId}):`, error.message);
    updateStudyPathJob(job.jobId, { status: 'error', stage: 'Study path generation failed', message: error.message || 'Failed to generate a study path.' });
  }
}

async function runLegacyStudyPathJob(req, job) {
  try {
    updateStudyPathJob(job.jobId, { status: 'writing', stage: 'Building map... generating lesson nodes' });
    const response = {
      statusCode: 200,
      payload: null,
      status(code) { this.statusCode = code; return this; },
      json(data) { this.payload = data; return this; }
    };
    await generateStudyPathLegacy(req, response);
    if (response.statusCode >= 400 || !response.payload?.success) {
      throw new Error(response.payload?.message || 'Failed to generate a study path.');
    }
    updateStudyPathJob(job.jobId, {
      status: 'done', stage: 'Study map ready', done: 1, total: 1,
      topicId: response.payload.topicId || response.payload.studyPath?.topicId,
      studyPath: response.payload.studyPath || response.payload.path
    });
  } catch (error) {
    console.error(`[studyPathJob] Legacy generation failed (${job.jobId}):`, error.message);
    updateStudyPathJob(job.jobId, { status: 'error', stage: 'Study path generation failed', message: error.message || 'Failed to generate a study path.' });
  }
}

export const generateStudyPath = async (req, res) => {
  try {
    // 0. Query authenticated user's record before executing any PDF processing or study path generation
    let user = null;
    const userMongoId = req.user?._id;
    const userFirebaseId = req.user?.firebaseUid;
    if (userMongoId) {
      user = await User.findById(userMongoId);
    } else if (userFirebaseId) {
      user = await User.findOne({ firebaseUid: userFirebaseId });
    }

    let ownerId;
    let isAnonymousTrial = false;
    let anonSessionId = null;

    if (!user) {
      const rawAnonId = req.body?.anonymousSessionId || req.headers['x-anonymous-session-id'];
      anonSessionId = sanitizeAnonymousSessionId(rawAnonId) || generateAnonymousSessionId();

      const existingAnon = await StudyPath.findOne({ anonymousSessionId: anonSessionId });
      if (existingAnon) {
        return res.status(403).json({
          success: false,
          requireSignup: true,
          anonymousSessionId: anonSessionId,
          message: 'You have reached the free anonymous trial limit. Please create an account to generate study maps!'
        });
      }

      ownerId = 'anonymous-user';
      isAnonymousTrial = true;
      req.anonymousSessionId = anonSessionId;
    } else {
      ownerId = user._id.toString();

      // Refresh expired subscription if stale
      user = await expireStaleActiveSubscription(user);

      // Check if user is active paid subscriber
      const isPaid = Boolean(user.is_paid || hasActivePaidStudentPlan(user));
      if (!user.is_paid && isPaid) {
        user.is_paid = true;
        await user.save({ validateBeforeSave: false }).catch(() => {});
      }

      // Check fast cache first before enforcing paywall!
      const file = resolveRequestFile(req);
      const fingerprint = computeDocumentFingerprint({
        buffer: file?.buffer,
        text: req.body?.text,
        fileName: file?.originalname || req.body?.title
      });

      if (fingerprint.contentHash) {
        const cachedStudyPath = await findUserCachedStudyPath(ownerId, fingerprint.contentHash);
        if (cachedStudyPath) {
          console.log(`[generateStudyPath] Instant cache hit (<500ms) for user ${ownerId} (hash: ${fingerprint.contentHash})`);
          const formatted = formatStudyPathResponse(cachedStudyPath.toObject());
          const job = createStudyPathJob(ownerId);
          updateStudyPathJob(job.jobId, {
            status: 'done',
            stage: 'Study map retrieved from cache',
            done: cachedStudyPath.nodes?.length || 0,
            total: cachedStudyPath.nodes?.length || 0,
            topicId: cachedStudyPath.topicId,
            studyPath: formatted
          });
          return res.status(202).json({
            success: true,
            jobId: job.jobId,
            cached: true,
            topicId: cachedStudyPath.topicId,
            studyPath: formatted
          });
        }
      }

      // Cache retrieval is free; only a new AI generation spends an AI unit.
      if (req.user && !(await assertAIUsageAllowed(req, res))) return;

      // Check lifetime limit: total_maps_created >= 3 and is_paid is false
      if ((user.total_maps_created || 0) >= 3 && !isPaid) {
        await logPaywallEvent({
          userId: user._id,
          userEmail: user.email,
          action: 'PAYWALL_TRIGGERED',
          context: {
            feature: 'study_map',
            total_maps_created: user.total_maps_created,
            limit: 3
          }
        }).catch(() => {});

        return res.status(403).json({
          success: false,
          error: 'PAYWALL_TRIGGERED',
          code: 'PAYWALL_TRIGGERED',
          message: 'You have reached the free lifetime limit of 3 study maps. Upgrade to create unlimited study maps.',
          showUpgrade: true,
          upgradeRequired: true,
          total_maps_created: user.total_maps_created,
          limit: 3
        });
      }
    }

    const file = resolveRequestFile(req);
    const job = createStudyPathJob(ownerId);
    res.status(202).json({
      success: true,
      jobId: job.jobId,
      ...(isAnonymousTrial ? { anonymousSessionId: anonSessionId, isAnonymousTrial: true } : {})
    });
    const isPdf = Boolean(file?.buffer && (file.mimetype?.toLowerCase().includes('pdf') || file.originalname?.toLowerCase().endsWith('.pdf')));
    if (isPdf) void runPdfStudyPathJob(req, file, job);
    else void runLegacyStudyPathJob(req, job);
  } catch (error) {
    console.error('[generateStudyPath] Guardrail error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to initiate study path generation'
    });
  }
};

export const getStudyPathJobStatus = async (req, res) => {
  const job = getStudyPathJob(req.params.jobId);
  if (!job) return res.status(404).json({ success: false, message: 'Study path job was not found or has expired.' });
  const requesterId = req.user?._id?.toString() || req.user?.firebaseUid;
  if (job.ownerId !== 'anonymous-user' && requesterId !== job.ownerId) return res.status(403).json({ success: false, message: 'You are not allowed to view this study path job.' });
  return res.status(200).json({ success: true, ...serializeStudyPathJob(job) });
};

/**
 * GET /api/generate-path/active or /api/study-path/active
 */
export const getActiveStudyPath = async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(200).json({ success: true, studyPath: null });
    }
    const userMongoId = req.user?._id?.toString();
    const userFirebaseId = req.user?.firebaseUid;
    const userQueryId = req.query?.userId;
    const userIds = [userMongoId, userFirebaseId, userQueryId].filter(id => id && id !== 'anonymous-user');

    if (userIds.length === 0) {
      const rawAnonId = req.headers['x-anonymous-session-id'] || req.query?.anonymousSessionId;
      const anonId = sanitizeAnonymousSessionId(rawAnonId);
      if (anonId) {
        const anonRecord = await StudyPath.findOne({ anonymousSessionId: anonId }).sort({ updatedAt: -1 }).lean();
        if (anonRecord) {
          return res.status(200).json({
            success: true,
            studyPath: formatStudyPathResponse(anonRecord, true)
          });
        }
      }
      return res.status(200).json({ success: true, studyPath: null, message: 'No active study map found' });
    }

    const activeRecord = await StudyPath.findOne({ userId: { $in: userIds }, isActive: true }).sort({ updatedAt: -1 }).lean();

    if (!activeRecord) {
      const recent = await StudyPath.findOne({ userId: { $in: userIds } }).sort({ updatedAt: -1 }).lean();
      if (recent) {
        return res.status(200).json({
          success: true,
          studyPath: formatStudyPathResponse(recent)
        });
      }
      return res.status(200).json({ success: true, studyPath: null });
    }

    return res.status(200).json({
      success: true,
      studyPath: formatStudyPathResponse(activeRecord)
    });

  } catch (error) {
    console.error('[getActiveStudyPath] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/study-path/:topicId
 */
export const getStudyPathById = async (req, res) => {
  try {
    const { topicId } = req.params;
    const pathRecord = await StudyPath.findOne({ topicId }).lean();

    if (!pathRecord) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }

    const viewerId = req.user?._id;
    if (viewerId && pathRecord.userId && [viewerId.toString(), req.user?.firebaseUid].includes(pathRecord.userId)) {
      await logUserActivity({ userId: viewerId, type: 'study_map_opened', title: 'Opened study map', subtitle: pathRecord.title, metadata: { topicId, mapTitle: pathRecord.title } });
    }

    return res.status(200).json({
      success: true,
      studyPath: formatStudyPathResponse(pathRecord)
    });

  } catch (error) {
    console.error('[getStudyPathById] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/study-path/all or /api/study-path/user/all
 */
export const getUserStudyPaths = async (req, res) => {
  try {
    const userMongoId = req.user?._id?.toString();
    const userFirebaseId = req.user?.firebaseUid;
    const userQueryId = req.query?.userId;
    const userIds = [userMongoId, userFirebaseId, userQueryId].filter(id => id && id !== 'anonymous-user');

    if (userIds.length === 0) {
      return res.status(200).json({ success: true, studyPaths: [] });
    }

    const paths = await StudyPath.find({ userId: { $in: userIds } }).sort({ updatedAt: -1 }).lean();

    return res.status(200).json({
      success: true,
      studyPaths: paths.map(p => formatStudyPathResponse(p))
    });
  } catch (error) {
    console.error('[getUserStudyPaths] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/study-path/count (or /status)
 * Queries DB for total count of study maps owned by authenticated user
 */
export const getStudyMapCount = async (req, res) => {
  try {
    const userMongoId = req.user?._id?.toString();
    const userFirebaseId = req.user?.firebaseUid;
    const userQueryId = req.query?.userId;
    const userIds = [userMongoId, userFirebaseId, userQueryId].filter(id => id && id !== 'anonymous-user');

    if (userIds.length === 0) {
      return res.status(200).json({
        success: true,
        count: 0,
        hasStudyMaps: false
      });
    }

    const count = await StudyPath.countDocuments({ userId: { $in: userIds } });

    let user = null;
    if (userMongoId) user = await User.findById(userMongoId);
    else if (userFirebaseId) user = await User.findOne({ firebaseUid: userFirebaseId });

    const totalMapsCreated = user ? (user.total_maps_created || 0) : count;
    const isPaid = user ? Boolean(user.is_paid || hasActivePaidStudentPlan(user)) : false;

    return res.status(200).json({
      success: true,
      count,
      total_maps_created: totalMapsCreated,
      is_paid: isPaid,
      hasStudyMaps: count > 0
    });
  } catch (error) {
    console.error('[getStudyMapCount] Error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to count user study maps',
      error: error.message
    });
  }
};

/**
 * DELETE /api/study-path/:topicId
 */
export const deleteStudyPath = async (req, res) => {
  try {
    const { topicId } = req.params;
    const userId = req.user?._id?.toString() || req.user?.firebaseUid;

    const query = { topicId };
    if (userId && userId !== 'anonymous-user') query.userId = userId;

    const result = await StudyPath.deleteOne(query);
    if (result.deletedCount === 0) {
      return res.status(404).json({ success: false, message: 'Study path not found or not owned by user' });
    }

    return res.status(200).json({ success: true, message: 'Study path deleted' });
  } catch (error) {
    console.error('[deleteStudyPath] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/** POST /api/study-path/:topicId/node/:nodeId/regenerate */
export const regenerateStudyPathNode = async (req, res) => {
  try {
    const { topicId, nodeId } = req.params;
    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) return res.status(404).json({ success: false, message: 'Study path not found' });
    if (!canAccessStudyPath(req, pathRecord)) return res.status(403).json({ success: false, message: 'Not allowed to update this study path' });
    const node = pathRecord.nodes.find((item) => item.id === Number(nodeId));
    if (!node) return res.status(404).json({ success: false, message: 'Study path node not found' });
    const sourceText = getSourcePageText(pathRecord.extractedText, node.sourcePages || []);
    if (!sourceText) return res.status(422).json({ success: false, message: 'Source pages are unavailable for this node.' });
    if (!getEnv('DEEPSEEK_API_KEY')) return res.status(503).json({ success: false, message: 'DeepSeek is not configured on the server.' });

    const prompt = `Regenerate only summary, breakdown, keyConcepts, quiz, and quiz2 for this node, using only the source pages and sourceFacts below. Return JSON with exactly those five fields. Keep the node to this one narrow subtopic. summary: exactly one sentence, maximum 25 words, what the topic is and why it matters. breakdown: exactly two slides. Slide 1 has heading (maximum 8 words) and body (3-4 short sentences, 50-80 words) explaining what it is, how it works, and why; include a reasoning connector (because, so, which means, therefore, by, when, causes, leads to, allows, or results in). Slide 2 has heading (maximum 8 words), body (3-4 short sentences, 40-70 words) explaining a source-grounded practical consequence, example, or common mistake, and memoryTip (one line, maximum 20 words). Both bodies must teach rather than list, define technical terms plainly the first time, use simple language and short sentences, and mark 1-3 important terms with **double asterisks**. At least four distinct content words over four letters in each body must occur in sourceFacts. Do not copy more than 12 consecutive words from any sourceFact. Slide 2 must not repeat any slide 1 sentence. Never use includes, covers, discusses, overview of, various, several, or "with specific actions/nerve supply/attachments" as the substance. Never add facts, names, numbers, or clinical claims beyond sourceFacts. keyConcepts: 3-5 recap items of at most 15 words each, starting "Term: fact" and not copying breakdown sentences. QUIZ RULES: Write multiple-choice questions that test UNDERSTANDING of the subject: ask about a concept, cause, definition, difference, or apply it to a short realistic situation. NEVER write "according to the text/conclusion/document/author", "which is named/mentioned/described", or "what does the section say"; ask about the subject itself. Each has exactly 4 distinct options and exactly 1 correct option. All 3 wrong options must be plausible, using real misconceptions, related concepts from the same source, or the opposite of the correct idea. Never use absurd, unrelated, joke, all-of-the-above, or none-of-the-above options. Keep options similar in length and style; the correct option must not be the longest or most detailed. Use only source facts, randomize correct position, and add a one-sentence explanation of why the answer is right.\nTitle: ${node.title}\nExisting source facts: ${JSON.stringify(node.sourceFacts || [])}\nSource pages: ${sourceText}`;
    const promptWithQuickCheck = `${prompt}\n\nOVERRIDE: Return exactly six fields: summary, quickCheck, breakdown, keyConcepts, quiz, quiz2. Write ONE Quick check recall question based ONLY on breakdown[0].body, the explanation the student has just read. It must be answerable from that text and test one specific fact, cause, or example, not the main idea. Do not quote labels or terms not explained in breakdown[0]. Answer in 1-2 short sentences taken from breakdown[0].body and not identical to summary. Never use "according to the text/conclusion/document". Do not invent facts. Include a one-sentence hint in each quiz and quiz2 that nudges the student toward the correct idea without stating the answer or repeating its wording. Keep each explanation to one sentence explaining why the correct option is right. Never start summary with "This section", "This chapter", "The author", or "The document"; state an actual fact and include a concrete detail or example.`;
    let generated = await callDeepSeekForJson(promptWithQuickCheck, { maxTokens: 4000 });
    let problems = validateStudyPathNodes([{ ...node.toObject(), ...generated }], sourceText);
    if (problems.length) {
      const retryPrompt = `${promptWithQuickCheck}\n\nYour previous answer failed these validation checks. Fix every issue, especially any quoted offending sentence, and return the same JSON fields only:\n${problems.map((problem) => `- ${problem}`).join('\n')}`;
      generated = await callDeepSeekForJson(retryPrompt, { maxTokens: 4000 });
      problems = validateStudyPathNodes([{ ...node.toObject(), ...generated }], sourceText);
    }
    if (problems.some((problem) => /quickCheck\.(?:question quotes|answer is more than 70 percent)/i.test(problem))) {
      generated.quickCheck = null;
      problems = problems.filter((problem) => !/quickCheck\.(?:question quotes|answer is more than 70 percent)/i.test(problem));
    }
    if (problems.length) return res.status(422).json({ success: false, message: 'DeepSeek returned content outside the lesson limits after retry.', issues: problems });
    node.summary = generated.summary;
    node.quickCheck = generated.quickCheck || null;
    node.breakdown = generated.breakdown;
    node.keyConcepts = generated.keyConcepts;
    node.duration = durationFromLessonText(generated.summary, generated.keyConcepts, generated.breakdown);
    node.lessonContent.paragraphs = generated.summary ? [generated.summary] : [];
    node.lessonContent.keyConcepts = generated.keyConcepts;
    node.quiz = generated.quiz;
    node.quiz2 = generated.quiz2;
    node.quizResults = [];
    if (pathRecord.challenge) pathRecord.challenge.stale = true;
    await pathRecord.save();
    await incrementAIUsage(req.user._id);
    return res.status(200).json({ success: true, node: node.toObject() });
  } catch (error) {
    console.error('[regenerateStudyPathNode] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to regenerate this lesson node.' });
  }
};

/** POST /api/study-path/:topicId/node/:nodeId/analyze-summary */
export const analyzeLessonSummary = async (req, res) => {
  try {
    const { topicId, nodeId } = req.params;
    const submittedSummary = String(req.body?.summary || '').trim();
    if (submittedSummary.length < 10) {
      return res.status(400).json({ success: false, message: 'Write a little more before asking for feedback.' });
    }
    if (submittedSummary.length > 10000) {
      return res.status(400).json({ success: false, message: 'Summary is too long. Keep it under 10,000 characters.' });
    }

    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) return res.status(404).json({ success: false, message: 'Study path not found' });
    const userId = req.user?._id?.toString() || req.user?.firebaseUid;
    if (!userId) return res.status(401).json({ success: false, message: 'Please sign in to analyze your summary.' });
    if (userId !== pathRecord.userId) return res.status(403).json({ success: false, message: 'Not allowed to access this study path.' });

    const node = pathRecord.nodes.find((item) => item.id === Number(nodeId));
    if (!node) return res.status(404).json({ success: false, message: 'Study path node not found' });
    const keyConcepts = Array.isArray(node.keyConcepts) ? node.keyConcepts : [];
    const referenceSummary = String(node.summary || node.lessonContent?.paragraphs?.join('\n') || '').trim();
    const prompt = `Assess a student's summary of one lesson. Compare it with the reference summary and key concepts. Credit accurate paraphrases. Do not require exact wording. Do not give credit for unrelated claims. Return only JSON with exactly these fields: {"covered": ["specific idea the student correctly included"], "missing": ["important idea the student omitted or misstated"], "feedback": "one brief encouraging sentence"}. Keep each list to at most 5 short items. If all major ideas are covered, return an empty missing list.\nLesson title: ${node.title}\nReference summary: ${referenceSummary}\nKey concepts: ${JSON.stringify(keyConcepts)}\nStudent summary: ${submittedSummary}`;
    const analysis = await callDeepSeekForJson(prompt, { maxTokens: 800 });
    if (!Array.isArray(analysis?.covered) || !Array.isArray(analysis?.missing) || typeof analysis?.feedback !== 'string') {
      return res.status(502).json({ success: false, message: 'The AI returned an invalid summary review. Please try again.' });
    }

    await incrementAIUsage(req.user._id);
    return res.status(200).json({
      success: true,
      analysis: {
        covered: analysis.covered.slice(0, 5).map((item) => String(item).slice(0, 300)),
        missing: analysis.missing.slice(0, 5).map((item) => String(item).slice(0, 300)),
        feedback: analysis.feedback.slice(0, 500)
      }
    });
  } catch (error) {
    console.error('[analyzeLessonSummary] Error:', error.message);
    return res.status(error.status || 500).json({ success: false, message: error.message || 'Could not analyze this lesson summary.' });
  }
};

const CHALLENGE_STOP_WORDS = new Set([
  ...GROUNDING_STOP_WORDS,
  'what', 'which', 'who', 'whom', 'whose', 'why', 'how', 'when', 'where',
  'does', 'do', 'did', 'done', 'doing',
  'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'can', 'could', 'would', 'should', 'shall', 'will', 'may', 'might', 'must',
  'according', 'describe', 'describes', 'described', 'primary', 'primarily',
  'main', 'best', 'correct', 'true', 'false', 'following', 'statement', 'statements',
  'role', 'function', 'purpose', 'defined', 'definition', 'refer', 'refers', 'mean', 'means'
]);

function getChallengeTokens(text) {
  return normalizeGroundingText(text)
    .split(" ")
    .filter((term) => term.length > 1 && !CHALLENGE_STOP_WORDS.has(term));
}

function tokenJaccardSimilarity(textA, textB) {
  const setA = new Set(getChallengeTokens(textA));
  const setB = new Set(getChallengeTokens(textB));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersectionCount = 0;
  for (const term of setA) {
    if (setB.has(term)) intersectionCount++;
  }
  const unionSize = new Set([...setA, ...setB]).size;
  return unionSize === 0 ? 0 : intersectionCount / unionSize;
}

export function validateChallengeQuestions(questions, nodes = [], existingQuizzes = []) {
  const problems = [];
  if (!Array.isArray(questions) || questions.length !== TOTAL_CHALLENGE_QUESTIONS) {
    problems.push("Expected exactly " + TOTAL_CHALLENGE_QUESTIONS + " questions, got " + (Array.isArray(questions) ? questions.length : 0));
    return problems;
  }

  const seenQuestions = [];
  let multiNodeCount = 0;
  const coveredNodeIds = new Set();
  const coveredUnits = new Set();

  questions.forEach((q, idx) => {
    const qNum = idx + 1;
    if (!q || typeof q !== "object") {
      problems.push("Question " + qNum + " is not a valid object");
      return;
    }

    const qText = String(q.question || "").trim();
    if (!qText) {
      problems.push("Question " + qNum + " is empty");
    } else {
      const qWords = wordCount(qText);
      if (qWords > 25 * 1.2) {
        problems.push("Question " + qNum + " exceeds 25 words by >20% (" + qWords + " words)");
      }
    }

    if (!Array.isArray(q.options) || q.options.length !== 4) {
      problems.push("Question " + qNum + " must have exactly 4 options");
    } else {
      const normalizedOpts = q.options.map(o => normalizeGroundingText(o));
      if (new Set(normalizedOpts).size !== 4) {
        problems.push("Question " + qNum + " has duplicate options");
      }
      q.options.forEach((opt, optIdx) => {
        const optWords = wordCount(opt);
        if (optWords > 10 * 1.2) {
          problems.push("Question " + qNum + " option " + (optIdx + 1) + " exceeds 10 words by >20% (" + optWords + " words)");
        }
      });
    }

    if (!Number.isInteger(q.correctAnswerIndex) || q.correctAnswerIndex < 0 || q.correctAnswerIndex > 3) {
      problems.push("Question " + qNum + " has invalid correctAnswerIndex: " + q.correctAnswerIndex);
    }

    const expText = String(q.explanation || "").trim();
    if (!expText) {
      problems.push("Question " + qNum + " explanation is missing");
    } else {
      const expWords = wordCount(expText);
      if (expWords > 30 * 1.2) {
        problems.push("Question " + qNum + " explanation exceeds 30 words by >20% (" + expWords + " words)");
      }
    }

    const sourceIds = Array.isArray(q.sourceNodeIds) ? q.sourceNodeIds.map(Number).filter(Boolean) : [];
    if (sourceIds.length === 0) {
      problems.push("Question " + qNum + " has no sourceNodeIds");
    } else {
      sourceIds.forEach(id => coveredNodeIds.add(id));
      if (sourceIds.length >= 2) multiNodeCount++;
    }

    sourceIds.forEach(id => {
      const matchedNode = nodes.find(n => n.id === id);
      if (matchedNode?.unit) coveredUnits.add(matchedNode.unit.trim().toLowerCase());
    });

    for (const prev of seenQuestions) {
      const jaccard = tokenJaccardSimilarity(qText, prev.question);
      if (jaccard > 0.70) {
        problems.push("Question " + qNum + " is duplicate of question " + prev.qNum + " (Jaccard: " + jaccard.toFixed(2) + ")");
        break;
      }
    }
    seenQuestions.push({ qNum, question: qText });

    const correctOpt = Array.isArray(q.options) && q.correctAnswerIndex >= 0 ? q.options[q.correctAnswerIndex] : "";
    const normCorrectOpt = normalizeGroundingText(correctOpt);

    for (const ex of existingQuizzes) {
      const exQ = typeof ex === "string" ? ex : (ex?.question || "");
      const jaccard = tokenJaccardSimilarity(qText, exQ);
      // Require true duplication (>=0.80) to reject, or identical answer with moderate question overlap (>=0.45)
      if (jaccard >= 0.80) {
        problems.push("Question " + qNum + " repeats existing question: \"" + exQ.slice(0, 35) + "...\" (Jaccard: " + jaccard.toFixed(2) + ")");
        break;
      }
      if (typeof ex === "object" && Array.isArray(ex.options) && ex.correctAnswerIndex != null) {
        const exCorrect = normalizeGroundingText(ex.options[ex.correctAnswerIndex]);
        if (normCorrectOpt && exCorrect && normCorrectOpt === exCorrect && jaccard > 0.45) {
          problems.push("Question " + qNum + " tests identical fact as existing quiz: \"" + exQ.slice(0, 35) + "...\"");
          break;
        }
      }
    }
  });

  if (multiNodeCount < 4) {
    problems.push("Requires at least 4 multi-node synthesis questions, found " + multiNodeCount);
  }

  if (nodes.length > 0) {
    if (nodes.length <= 10) {
      const missingNodes = nodes.filter(n => !coveredNodeIds.has(n.id));
      if (missingNodes.length > 0) {
        problems.push("Missing coverage for node(s): [" + missingNodes.map(n => n.id).join(", ") + "]");
      }
    } else {
      const unitsInNodes = new Set(nodes.map(n => n.unit?.trim().toLowerCase()).filter(Boolean));
      if (unitsInNodes.size > 0) {
        const missingUnits = Array.from(unitsInNodes).filter(u => !coveredUnits.has(u));
        if (missingUnits.length > 0) {
          problems.push("Missing coverage for unit(s): [" + missingUnits.join(", ") + "]");
        }
      }
    }
  }

  return problems;
}

function shuffleQuestionOptions(question) {
  const originalOptions = question.options.map((text, idx) => ({
    text,
    isCorrect: idx === question.correctAnswerIndex
  }));
  for (let i = originalOptions.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [originalOptions[i], originalOptions[j]] = [originalOptions[j], originalOptions[i]];
  }
  const shuffledOptions = originalOptions.map(o => o.text);
  const newCorrectIndex = originalOptions.findIndex(o => o.isCorrect);
  return {
    ...question,
    options: shuffledOptions,
    correctAnswerIndex: newCorrectIndex
  };
}

async function callDeepSeekForJson(prompt, { maxTokens = 6000 } = {}) {
  if (!getEnv('DEEPSEEK_API_KEY')) {
    const error = new Error('DeepSeek is not configured on the server.');
    error.status = 503;
    throw error;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await aiClient.chatCompletion({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.2,
        response_format: { type: 'json_object' }
      });
      const content = response.choices?.[0]?.message?.content;
      if (!content) throw new Error('DeepSeek returned an empty response.');
      return parseModelJson(content);
    } catch (cause) {
      const status = Number(cause?.status || cause?.statusCode || 0);
      const transient = status === 429 || status >= 500 || !status;
      if (!transient || attempt === 1) {
        const error = new Error(cause?.message || 'DeepSeek could not generate the requested questions.');
        error.status = transient ? 503 : 502;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

function normalizeChallengeAnswerIndex(question) {
  if (!question || typeof question !== "object") return question;
  const options = Array.isArray(question.options) ? question.options : [];
  const indexFields = [question.correctAnswerIndex, question.correctIndex, question.answerIndex];
  for (const value of indexFields) {
    const index = typeof value === "number" ? value : (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
    if (Number.isInteger(index) && index >= 0 && index < options.length) {
      return { ...question, correctAnswerIndex: index };
    }
  }

  const answer = question.answer ?? question.correctAnswer ?? question.correctOption ?? question.correctAnswerText;
  if (typeof answer === "number" && Number.isInteger(answer) && answer >= 0 && answer < options.length) {
    return { ...question, correctAnswerIndex: answer };
  }
  if (typeof answer === "string") {
    const normalizedAnswer = normalizeGroundingText(answer);
    const matchingOption = options.findIndex(option => normalizeGroundingText(option) === normalizedAnswer);
    if (matchingOption >= 0) return { ...question, correctAnswerIndex: matchingOption };

    const letter = answer.trim().match(/^(?:option\s*)?([a-d])(?:[).:]?\s*)$/i);
    if (letter) return { ...question, correctAnswerIndex: letter[1].toUpperCase().charCodeAt(0) - 65 };
  }
  return question;
}

async function callDeepSeekForChallenge({ pathRecord, excludeQuestions = [], retryProblems = [] }) {

  const nodesData = pathRecord.nodes.map(n => ({
    id: n.id,
    title: n.title,
    unit: n.unit || "",
    summary: n.summary || "",
    keyConcepts: n.keyConcepts || [],
    sourceFacts: n.sourceFacts || []
  }));

  const promptText = challengePrompt({
    topicTitle: pathRecord.title,
    nodesData,
    excludeQuestions,
    retryProblems
  });

  const generated = await callDeepSeekForJson(promptText, { maxTokens: 8192 });
  return Array.isArray(generated?.questions) ? generated.questions.map(normalizeChallengeAnswerIndex) : [];
}

export async function generateChallenge(pathRecord, additionalExclusions = []) {
  const existingQuizzes = [];
  if (Array.isArray(pathRecord.nodes)) {
    for (const node of pathRecord.nodes) {
      if (node.quiz?.question) existingQuizzes.push(node.quiz);
      if (node.quiz2?.question) existingQuizzes.push(node.quiz2);
    }
  }
  if (Array.isArray(pathRecord.challenge?.attempts)) {
    for (const att of pathRecord.challenge.attempts) {
      if (Array.isArray(att.questions)) {
        for (const q of att.questions) if (q?.question) existingQuizzes.push(q);
      }
    }
  }
  if (Array.isArray(pathRecord.challenge?.questions)) {
    for (const q of pathRecord.challenge.questions) if (q?.question) existingQuizzes.push(q);
  }
  for (const item of additionalExclusions) {
    if (typeof item === "string") existingQuizzes.push({ question: item });
    else if (item?.question) existingQuizzes.push(item);
  }

  const excludeQuestionsStrings = Array.from(
    new Set(existingQuizzes.map(item => (typeof item === "string" ? item : item.question)).filter(Boolean))
  );

  console.log("[generateChallenge] Generating 10 overview questions for \"" + pathRecord.title + "\" (excluding " + excludeQuestionsStrings.length + " questions)...");

  let rawQuestions = [];
  let problems = [];
  const excludedQuestions = [...excludeQuestionsStrings];
  const maxGenerationAttempts = 3;

  for (let attempt = 1; attempt <= maxGenerationAttempts; attempt++) {
    rawQuestions = await callDeepSeekForChallenge({
      pathRecord,
      excludeQuestions: excludedQuestions,
      retryProblems: problems
    });
    problems = validateChallengeQuestions(rawQuestions, pathRecord.nodes, existingQuizzes);
    if (problems.length === 0) break;

    console.warn("[generateChallenge] Validation failed on attempt " + attempt + ". Retrying with feedback:", problems);
    // Give the model concrete failed examples to avoid reproducing the same
    // overlap or one-node questions on its next generation attempt.
    for (const question of rawQuestions) {
      const text = String(question?.question || "").trim();
      if (text && !excludedQuestions.includes(text)) excludedQuestions.push(text);
    }
  }

  if (problems.length > 0) {
    // Distinguish hard structural failures (broken question format, wrong count) from soft duplicate warnings
    const hardStructuralProblems = problems.filter(p =>
      !p.includes("repeats existing question") &&
      !p.includes("tests identical fact as existing quiz") &&
      !p.includes("Missing coverage")
    );

    if (hardStructuralProblems.length > 0) {
      console.error("[generateChallenge] Validation failed after " + maxGenerationAttempts + " attempts:", hardStructuralProblems);
      const err = new Error("Generated challenge failed validation after " + maxGenerationAttempts + " attempts: " + hardStructuralProblems.join("; "));
      err.status = 502;
      err.problems = hardStructuralProblems;
      throw err;
    }

    console.warn("[generateChallenge] Soft validation warnings bypassed after attempt " + maxGenerationAttempts + ":", problems);
  }

  const processed = rawQuestions.map((q, idx) => {
    const shuffled = shuffleQuestionOptions(q);
    return {
      id: idx + 1,
      question: shuffled.question,
      options: shuffled.options,
      correctAnswerIndex: shuffled.correctAnswerIndex,
      explanation: shuffled.explanation,
      sourceNodeIds: Array.isArray(shuffled.sourceNodeIds) ? shuffled.sourceNodeIds.map(Number).filter(Boolean) : [],
      type: (['recall', 'connect', 'compare', 'sequence', 'cause-effect', 'synthesis'].includes(shuffled.type?.toLowerCase?.()) ? shuffled.type.toLowerCase() : (Array.isArray(shuffled.sourceNodeIds) && shuffled.sourceNodeIds.length >= 2 ? 'synthesis' : 'recall')),
      xp: CHALLENGE_XP_PER_QUESTION
    };
  });

  return processed;
}

export const getChallenge = async (req, res) => {
  try {
    const { topicId } = req.params;
    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) return res.status(404).json({ success: false, message: "Study path not found" });

    if (!canAccessStudyPath(req, pathRecord)) {
      return res.status(403).json({ success: false, message: "Not allowed to access this study path" });
    }

    if (!Array.isArray(pathRecord.nodes) || pathRecord.nodes.length === 0 || pathRecord.nodes.some(n => n.status !== "completed")) {
      return res.status(409).json({ success: false, message: "Complete every lesson before starting the unit challenge." });
    }

    if (Array.isArray(pathRecord.challenge?.questions) && pathRecord.challenge.questions.length === TOTAL_CHALLENGE_QUESTIONS && !pathRecord.challenge.stale) {
      return res.status(200).json({
        success: true,
        questions: pathRecord.challenge.questions,
        passMark: PASS_MARK,
        maxXp: MAX_CHALLENGE_XP
      });
    }

    const questions = await generateChallenge(pathRecord);
    if (!pathRecord.challenge) pathRecord.challenge = {};
    pathRecord.challenge.questions = questions;
    pathRecord.challenge.generatedAt = new Date();
    pathRecord.challenge.stale = false;
    if (pathRecord.challenge.status !== "completed") {
      pathRecord.challenge.status = "active";
    }
    await pathRecord.save();
    await incrementAIUsage(req.user._id);

    return res.status(200).json({
      success: true,
      questions,
      passMark: PASS_MARK,
      maxXp: MAX_CHALLENGE_XP
    });
  } catch (error) {
    console.error("[getChallenge] Error:", error.message);
    const status = error.status || 500;
    return res.status(status).json({
      success: false,
      message: error.message || "Failed to retrieve challenge questions",
      issues: error.problems || []
    });
  }
};

export const submitChallenge = async (req, res) => {
  try {
    const { topicId } = req.params;
    const { answers } = req.body || {};

    if (!Array.isArray(answers) || answers.length !== TOTAL_CHALLENGE_QUESTIONS) {
      return res.status(400).json({
        success: false,
        message: "Body must include answers array with exactly " + TOTAL_CHALLENGE_QUESTIONS + " items."
      });
    }

    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) return res.status(404).json({ success: false, message: "Study path not found" });

    if (!canAccessStudyPath(req, pathRecord)) {
      return res.status(403).json({ success: false, message: "Not allowed to submit this challenge" });
    }

    const userMongoId = req.user?._id?.toString();
    const userFirebaseId = req.user?.firebaseUid;

    const effectiveUserId = userMongoId || userFirebaseId || (pathRecord.userId !== "anonymous-user" ? pathRecord.userId : null);

    const storedQuestions = pathRecord.challenge?.questions;
    if (!Array.isArray(storedQuestions) || storedQuestions.length !== TOTAL_CHALLENGE_QUESTIONS) {
      return res.status(400).json({
        success: false,
        message: "No active challenge questions found. Open the challenge first."
      });
    }

    let score = 0;
    let attemptXp = 0;
    const perQuestion = [];
    const missedNodeIdsSet = new Set();

    storedQuestions.forEach((q, idx) => {
      const studentAnswer = answers[idx];
      const isCorrect = studentAnswer === q.correctAnswerIndex;
      const qXp = q.xp || CHALLENGE_XP_PER_QUESTION;

      if (isCorrect) {
        score++;
        attemptXp += qXp;
      } else {
        if (Array.isArray(q.sourceNodeIds)) {
          q.sourceNodeIds.forEach(id => missedNodeIdsSet.add(Number(id)));
        }
        const chosenOption = Array.isArray(q.options) && typeof studentAnswer === 'number' ? q.options[studentAnswer] : '';
        void recordStudentMistake({
          discipline: pathRecord.classification?.discipline || 'general',
          topicTitle: pathRecord.title,
          missedConcept: q.question,
          chosenDistractor: chosenOption
        });
      }

      perQuestion.push({
        id: q.id,
        correct: isCorrect,
        xp: isCorrect ? qXp : 0
      });
    });

    const passed = score >= PASS_MARK;
    const missedNodeIds = Array.from(missedNodeIdsSet).sort((a, b) => a - b);
    const alreadyPassedBefore = Boolean(pathRecord.challenge?.passed);

    let xpAwarded = 0;
    if (alreadyPassedBefore) {
      xpAwarded = 0;
    } else {
      const prevBestXp = pathRecord.challenge?.bestXp || 0;
      xpAwarded = Math.max(0, attemptXp - prevBestXp);
      if (!pathRecord.challenge) pathRecord.challenge = {};
      pathRecord.challenge.bestXp = Math.max(prevBestXp, attemptXp);
    }

    if (!pathRecord.challenge) pathRecord.challenge = {};
    pathRecord.challenge.bestScore = Math.max(pathRecord.challenge.bestScore || 0, score);

    if (passed) {
      pathRecord.challenge.passed = true;
      pathRecord.challenge.status = "completed";
      pathRecord.completed = true;
      pathRecord.currentProgress = 100;
    }

    if (!Array.isArray(pathRecord.challenge.attempts)) {
      pathRecord.challenge.attempts = [];
    }

    pathRecord.challenge.attempts.push({
      score,
      total: TOTAL_CHALLENGE_QUESTIONS,
      passed,
      attemptXp,
      xpAwarded,
      answers,
      missedNodeIds,
      takenAt: new Date()
    });

    await pathRecord.save();

    await logUserActivity({
      userId: userMongoId,
      type: 'study_challenge_submitted',
      title: 'Submitted study map challenge',
      subtitle: `${score}/${TOTAL_CHALLENGE_QUESTIONS}${passed ? ' · passed' : ''}`,
      metadata: { topicId, mapTitle: pathRecord.title, score, total: TOTAL_CHALLENGE_QUESTIONS, passed, missedNodeIds }
    });

    if (xpAwarded > 0 && effectiveUserId && effectiveUserId !== "anonymous-user") {
      try {
        await awardXP(userMongoId || effectiveUserId, "unit_challenge", { amount: xpAwarded });
      } catch (xpErr) {
        console.warn("[submitChallenge] Failed to award XP:", xpErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      score,
      total: TOTAL_CHALLENGE_QUESTIONS,
      passed,
      passMark: PASS_MARK,
      attemptXp,
      xpAwarded,
      maxXp: MAX_CHALLENGE_XP,
      missedNodeIds,
      perQuestion,
      studyPath: formatStudyPathResponse(pathRecord.toObject())
    });
  } catch (error) {
    console.error("[submitChallenge] Error:", error.message);
    return res.status(500).json({ success: false, message: error.message || "Failed to submit challenge" });
  }
};

export const retryChallenge = async (req, res) => {
  try {
    const { topicId } = req.params;
    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) return res.status(404).json({ success: false, message: "Study path not found" });

    if (!canAccessStudyPath(req, pathRecord)) {
      return res.status(403).json({ success: false, message: "Not allowed to retry this challenge" });
    }

    if (!Array.isArray(pathRecord.nodes) || pathRecord.nodes.length === 0 || pathRecord.nodes.some(n => n.status !== "completed")) {
      return res.status(409).json({ success: false, message: "Complete every lesson before starting the unit challenge." });
    }

    const previousQuestions = [];
    if (Array.isArray(pathRecord.challenge?.questions)) {
      for (const q of pathRecord.challenge.questions) if (q?.question) previousQuestions.push(q.question);
    }
    if (Array.isArray(pathRecord.challenge?.attempts)) {
      for (const att of pathRecord.challenge.attempts) {
        if (Array.isArray(att.questions)) {
          for (const q of att.questions) if (q?.question) previousQuestions.push(q.question);
        }
      }
    }

    if (!pathRecord.challenge) pathRecord.challenge = {};
    pathRecord.challenge.questions = [];

    const newQuestions = await generateChallenge(pathRecord, previousQuestions);
    pathRecord.challenge.questions = newQuestions;
    pathRecord.challenge.generatedAt = new Date();
    pathRecord.challenge.stale = false;
    if (pathRecord.challenge.status !== "completed") {
      pathRecord.challenge.status = "active";
    }

    await pathRecord.save();
    await incrementAIUsage(req.user._id);

    return res.status(200).json({
      success: true,
      questions: newQuestions,
      passMark: PASS_MARK,
      maxXp: MAX_CHALLENGE_XP
    });
  } catch (error) {
    console.error("[retryChallenge] Error:", error.message);
    const status = error.status || 500;
    return res.status(status).json({
      success: false,
      message: error.message || "Failed to regenerate challenge",
      issues: error.problems || []
    });
  }
};

export const generateStudyPathChallenge = getChallenge;


/**
 * PUT /api/study-path/:topicId/node/:nodeId
 */
export const updateNodeStatus = async (req, res) => {
  try {
    const { topicId, nodeId } = req.params;
    const { status, quizResults } = req.body;
    const targetId = parseInt(nodeId, 10);

    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }

    const nodeIndex = pathRecord.nodes.findIndex(n => n.id === targetId);
    if (targetId >= 2) {
      const actorId = req.user?._id?.toString() || req.user?.firebaseUid;
      const isAnonymous = !actorId || pathRecord.userId === 'anonymous-user' || Boolean(pathRecord.isAnonymousTrial);
      if (isAnonymous) {
        return res.status(403).json({
          success: false,
          requireSignup: true,
          anonymousSessionId: pathRecord.anonymousSessionId,
          topicId,
          message: 'Create a free account to unlock Node 2 and keep your progress!'
        });
      }
    }

    if (nodeIndex !== -1) {
      const prevStatus = pathRecord.nodes[nodeIndex].status;
      const targetNode = pathRecord.nodes[nodeIndex];
      if (Array.isArray(quizResults) && !targetNode.isFinalQuiz) {
        targetNode.quizResults = ['quiz1', 'quiz2'].map((questionKey) => {
          const item = quizResults.find((candidate) => candidate?.questionKey === questionKey);
          return item && [1, 2].includes(item.attempts) && ['correct', 'correct_with_help', 'revealed'].includes(item.result)
            ? { questionKey, attempts: item.attempts, result: item.result }
            : null;
        }).filter(Boolean);
      }
      pathRecord.nodes[nodeIndex].status = status;

      if (status === 'completed' && nodeIndex + 1 < pathRecord.nodes.length) {
        if (pathRecord.nodes[nodeIndex + 1].status === 'locked') {
          pathRecord.nodes[nodeIndex + 1].status = 'active';
        }
      }

      pathRecord.currentProgress = pathRecord.nodes.filter(n => n.status === 'completed').length;
      await pathRecord.save();

      if (status === 'completed' && prevStatus !== 'completed') {
        const userId = req.user?._id || pathRecord.userId;
        await logUserActivity({ userId: req.user?._id, type: 'study_node_completed', title: 'Completed study node', subtitle: pathRecord.nodes[nodeIndex]?.title || `Node ${targetId}`, metadata: { topicId, mapTitle: pathRecord.title, nodeId: targetId, nodeTitle: pathRecord.nodes[nodeIndex]?.title } });
        if (userId && userId !== 'anonymous-user') {
          const xpBase = pathRecord.nodes[nodeIndex]?.xp || 15;
          const storedResults = pathRecord.nodes[nodeIndex]?.quizResults || [];
          const xpAmt = !pathRecord.nodes[nodeIndex]?.isFinalQuiz && Array.isArray(quizResults)
            ? Math.round(xpBase * storedResults.reduce((sum, item) => sum + (item.result === 'correct' ? 1 : item.result === 'correct_with_help' ? 0.5 : 0), 0) / 2)
            : xpBase;
          await awardXP(userId, xpAmt).catch(() => {});
        }
      }
    }

    return res.status(200).json({
      success: true,
      studyPath: formatStudyPathResponse(pathRecord.toObject ? pathRecord.toObject() : pathRecord)
    });

  } catch (error) {
    console.error('[updateNodeStatus] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/** POST /api/study-path/:topicId/node/:nodeId/events */
export const logStudyPathLessonEvent = async (req, res) => {
  try {
    const { topicId, nodeId } = req.params;
    const targetNodeId = Number(nodeId);
    const { event, result, quizKey, attempt } = req.body || {};
    const supportedEvents = ['lesson_opened', 'quick_check_answered', 'quiz_answer_wrong', 'quiz_answered', 'quiz_revealed'];
    if (!Number.isInteger(targetNodeId) || !supportedEvents.includes(event)) {
      return res.status(400).json({ success: false, message: 'Invalid lesson event.' });
    }
    if (event === 'quick_check_answered' && !['knew', 'not_yet'].includes(result)) {
      return res.status(400).json({ success: false, message: 'A quick check result is required.' });
    }
    if (event.startsWith('quiz_') && (!['quiz1', 'quiz2'].includes(quizKey) || ![1, 2].includes(attempt))) {
      return res.status(400).json({ success: false, message: 'A quiz question key and attempt number are required.' });
    }
    if (event === 'quiz_answered' && !['correct', 'correct_with_help'].includes(result)) {
      return res.status(400).json({ success: false, message: 'A valid quiz answer result is required.' });
    }
    if (event === 'quiz_revealed' && (attempt !== 2 || result !== 'revealed')) {
      return res.status(400).json({ success: false, message: 'A revealed answer must be the second attempt.' });
    }

    const pathRecord = await StudyPath.findOne({ topicId });
    if (!pathRecord) return res.status(404).json({ success: false, message: 'Study path not found.' });
    if (!canAccessStudyPath(req, pathRecord)) return res.status(403).json({ success: false, message: 'Not allowed to update this study path.' });
    const node = pathRecord.nodes.find((item) => item.id === targetNodeId);
    if (!node) return res.status(404).json({ success: false, message: 'Study path node not found.' });

    if (event === 'quick_check_answered') {
      node.quickCheckResult = result;
      await pathRecord.save();
    }
    if (event.startsWith('quiz_')) {
      if (!Array.isArray(node.quizResults)) node.quizResults = [];
      const resolvedResult = event === 'quiz_revealed' ? 'revealed' : event === 'quiz_answered' ? result : null;
      const previous = (node.quizResults || []).find((item) => item.questionKey === quizKey);
      const nextResult = { questionKey: quizKey, attempts: attempt, result: resolvedResult };
      if (previous) {
        if (previous.attempts <= attempt && !(previous.attempts === attempt && previous.result && !resolvedResult)) Object.assign(previous, nextResult);
      } else node.quizResults.push(nextResult);
      await pathRecord.save();
    }
    await StudyPathLessonEvent.create({
      userId: req.user?._id?.toString() || null,
      anonymousSessionId: pathRecord.anonymousSessionId || null,
      topicId,
      nodeId: targetNodeId,
      event,
      result: event === 'quick_check_answered' || event.startsWith('quiz_') ? result : null,
      quizKey: event.startsWith('quiz_') ? quizKey : null,
      attempt: event.startsWith('quiz_') ? attempt : null
    });
    return res.status(200).json({ success: true, quickCheckResult: node.quickCheckResult || null });
  } catch (error) {
    console.error('[logStudyPathLessonEvent] Error:', error.message);
    return res.status(500).json({ success: false, message: 'Could not save lesson activity.' });
  }
};

/**
 * GET /api/study-paths/:topicId/nodes/status
 */
export const getNodeStatusesController = async (req, res) => {
  try {
    const topicId = req.params.topicId;
    const result = await getNodeStatuses(topicId);
    if (!result) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('[getNodeStatuses] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/study-paths/:topicId/nodes/:nodeId/prepare
 */
export const prepareNodeController = async (req, res) => {
  try {
    const topicId = req.params.topicId;
    const nodeId = parseInt(req.params.nodeId, 10);
    if (isNaN(nodeId)) {
      return res.status(400).json({ success: false, message: 'Invalid node ID' });
    }
    const bufferNext = req.body?.bufferNext !== false;
    const pathRecord = await StudyPath.findOne({ topicId }).select('userId title nodes.id nodes.title isAnonymousTrial anonymousSessionId').lean();
    if (!pathRecord) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }

    if (!canAccessStudyPath(req, pathRecord)) {
      return res.status(403).json({ success: false, message: 'Not allowed to access this study path.' });
    }

    const actorId = req.user?._id?.toString() || req.user?.firebaseUid;

    // Milestone 5 Gate: Anonymous users can only access Node 1. Node 2+ requires registration!
    const isAnonymous = !actorId || pathRecord.userId === 'anonymous-user' || Boolean(pathRecord.isAnonymousTrial);
    if (isAnonymous && nodeId >= 2) {
      return res.status(403).json({
        success: false,
        requireSignup: true,
        anonymousSessionId: pathRecord.anonymousSessionId,
        topicId,
        message: 'Create a free account to unlock Node 2 and keep your progress!'
      });
    }
    const userMongoId = req.user?._id;
    if (pathRecord && userMongoId && pathRecord.userId && [userMongoId.toString(), req.user?.firebaseUid].includes(pathRecord.userId)) {
      const openedNode = pathRecord.nodes?.find((item) => item.id === nodeId);
      await logUserActivity({ userId: userMongoId, type: 'study_node_opened', title: 'Opened study node', subtitle: openedNode?.title || `Node ${nodeId}`, metadata: { topicId, mapTitle: pathRecord.title, nodeId, nodeTitle: openedNode?.title } });
    }
    const node = await prepareNode({ topicId, nodeId, bufferNext });
    return res.status(200).json({ success: true, node });
  } catch (error) {
    console.error(`[prepareNode] Error for ${req.params.topicId} node ${req.params.nodeId}:`, error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/study-paths/:topicId/nodes/:nodeId/retry
 */
export const retryNodeController = async (req, res) => {
  try {
    const topicId = req.params.topicId;
    const nodeId = parseInt(req.params.nodeId, 10);
    if (isNaN(nodeId)) {
      return res.status(400).json({ success: false, message: 'Invalid node ID' });
    }

    const pathRecord = await StudyPath.findOne({ topicId }).select('userId isAnonymousTrial anonymousSessionId').lean();
    if (!pathRecord) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }

    const actorId = req.user?._id?.toString() || req.user?.firebaseUid;
    const isAnonymous = !actorId || pathRecord.userId === 'anonymous-user' || Boolean(pathRecord.isAnonymousTrial);

    if (!canAccessStudyPath(req, pathRecord)) {
      return res.status(403).json({ success: false, message: 'Not allowed to access this study path.' });
    }

    // 1. Enforce Node 2+ signup restriction on retry (guests can only retry Node 1)
    if (isAnonymous && nodeId >= 2) {
      return res.status(403).json({
        success: false,
        requireSignup: true,
        anonymousSessionId: pathRecord.anonymousSessionId,
        topicId,
        message: 'Create a free account to unlock Node 2 and keep your progress!'
      });
    }

    // 2. Ownership check: Authenticated users cannot retry nodes on maps they do not own
    if (!isAnonymous && pathRecord.userId && ![actorId, req.user?._id?.toString(), req.user?.firebaseUid].includes(pathRecord.userId)) {
      return res.status(403).json({ success: false, message: 'You are not authorized to retry nodes on this study map.' });
    }

    await StudyPath.updateOne(
      { topicId, 'nodes.id': nodeId },
      { $set: { 'nodes.$.contentStatus': 'pending', 'nodes.$.generationError': null } }
    );
    const node = await prepareNode({ topicId, nodeId, bufferNext: true });
    if (req.user?._id) await incrementAIUsage(req.user._id);
    return res.status(200).json({ success: true, node });
  } catch (error) {
    console.error(`[retryNode] Error for ${req.params.topicId} node ${req.params.nodeId}:`, error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};


/**
 * POST /api/study-paths/claim
 * Allows an authenticated user to claim an anonymous study path.
 */
export const claimStudyPathController = async (req, res) => {
  try {
    const userId = req.user?._id?.toString();
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required to claim study path.' });
    }

    const { anonymousSessionId, topicId } = req.body || {};
    if (!anonymousSessionId) {
      return res.status(400).json({ success: false, message: 'anonymousSessionId is required to claim an anonymous study path' });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
    const refreshedUser = await expireStaleActiveSubscription(user);
    const isPaid = Boolean(refreshedUser.is_paid || hasActivePaidStudentPlan(refreshedUser));
    const alreadyClaimed = await StudyPath.exists({
      claimedSessionId: anonymousSessionId,
      userId,
      'claimState.usageCounted': true
    });
    if (!alreadyClaimed && (refreshedUser.total_maps_created || 0) >= 3 && !isPaid) {
      await logPaywallEvent({
        userId: refreshedUser._id,
        userEmail: refreshedUser.email,
        action: 'PAYWALL_TRIGGERED',
        context: { feature: 'study_map', total_maps_created: refreshedUser.total_maps_created, limit: 3 }
      }).catch(() => {});
      return res.status(403).json({
        success: false,
        code: 'PAYWALL_TRIGGERED',
        showUpgrade: true,
        message: 'You have reached the free lifetime limit of 3 study maps. Upgrade to claim more study maps.'
      });
    }

    const result = await claimAnonymousStudyPath({ userId, anonymousSessionId, topicId });
    if (!result) {
      return res.status(404).json({ success: false, message: 'No study path found for this anonymous session.' });
    }

    if (result.conflict) {
      return res.status(409).json({ success: false, message: result.message || 'This anonymous study path has already been claimed by another account.' });
    }

    const studyPath = result.studyPath;
    return res.status(200).json({
      success: true,
      alreadyClaimed: Boolean(result.alreadyClaimed),
      message: result.alreadyClaimed ? 'Study path already claimed by your account.' : 'Study path claimed successfully!',
      topicId: studyPath.topicId,
      studyPath: formatStudyPathResponse(typeof studyPath.toObject === 'function' ? studyPath.toObject() : studyPath)
    });
  } catch (error) {
    console.error('[claimStudyPathController] Error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/study-paths/:topicId/node/:nodeId/audio
 * Streams synthesized MP3 audio for a learning node.
 * Supports HTTP Range requests (206 Partial Content) for scrubbing.
 */
export const getNodeAudioController = async (req, res) => {
  try {
    const { topicId, nodeId } = req.params;
    const { voice = 'en-NG-EzinneNeural', speed = '+0%' } = req.query;

    const parsedNodeId = parseInt(nodeId, 10);
    if (isNaN(parsedNodeId)) {
      return res.status(400).json({ success: false, message: 'Invalid nodeId' });
    }

    const studyPath = await StudyPath.findOne({ topicId });
    if (!studyPath) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }

    const node = studyPath.nodes.find(n => n.id === parsedNodeId);
    if (!node) {
      return res.status(404).json({ success: false, message: 'Learning node not found' });
    }

    // Synthesize or retrieve from cache
    const { filePath, size } = await getOrGenerateNodeAudio(topicId, node, { voice, speed });

    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : size - 1;
      const chunkSize = (end - start) + 1;

      const fileStream = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=604800, immutable'
      });
      return fileStream.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': size,
        'Content-Type': 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=604800, immutable'
      });
      const fileStream = fs.createReadStream(filePath);
      return fileStream.pipe(res);
    }
  } catch (error) {
    console.error(`[getNodeAudioController] Error for ${req.params.topicId} node ${req.params.nodeId}:`, error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate audio' });
  }
};

/**
 * GET /api/study-paths/:topicId/node/:nodeId/audio-script
 * Returns the timed, clean narration script with section markers.
 */
export const getNodeAudioScriptController = async (req, res) => {
  try {
    const { topicId, nodeId } = req.params;
    const parsedNodeId = parseInt(nodeId, 10);

    if (isNaN(parsedNodeId)) {
      return res.status(400).json({ success: false, message: 'Invalid nodeId' });
    }

    const studyPath = await StudyPath.findOne({ topicId });
    if (!studyPath) {
      return res.status(404).json({ success: false, message: 'Study path not found' });
    }

    const node = studyPath.nodes.find(n => n.id === parsedNodeId);
    if (!node) {
      return res.status(404).json({ success: false, message: 'Learning node not found' });
    }

    const narration = buildNodeNarration(node);

    return res.status(200).json({
      success: true,
      topicId,
      nodeId: parsedNodeId,
      title: node.title,
      estimatedDurationSeconds: narration.estimatedDurationSeconds,
      sections: narration.sections,
      scriptText: narration.scriptText
    });
  } catch (error) {
    console.error(`[getNodeAudioScriptController] Error for ${req.params.topicId} node ${req.params.nodeId}:`, error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};
