import mongoose from 'mongoose';
import User from '../models/User.js';
import Transaction from '../models/Transaction.js';
import CBTResult from '../models/CBTResult.js';
import StudySession from '../models/StudySession.js';
import FlashcardProgress from '../models/FlashcardProgress.js';
import Streak from '../models/Streak.js';
import StudyNote from '../models/StudyNote.js';
import QuizSession from '../models/QuizSession.js';
import FlashCardDeck from '../models/FlashCardDeck.js';
import Class from '../models/Class.js';
import Reminder from '../models/Reminder.js';
import LibraryMaterial from '../models/LibraryMaterial.js';
import UserProgress from '../models/UserProgress.js';
import UserDailyActivity from '../models/UserDailyActivity.js';
import UserStats from '../models/UserStats.js';
import ChatHistory from '../models/ChatHistory.js';
import PaywallEvent from '../models/PaywallEvent.js';
import ExplanationCache from '../models/ExplanationCache.js';
import UserActivity from '../models/UserActivity.js';
import StudyPath from '../models/StudyPath.js';
import FunnelEvent from '../models/FunnelEvent.js';
import { PLANS } from '../config/plans.js';
import { syncRoleFromFirestore } from '../utils/firestoreUserSync.js';

const userId = (id) => new mongoose.Types.ObjectId(id);

const todayStart = () => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
};

/** Local-midnight start of yesterday (same TZ as todayStart). */
const yesterdayStart = () => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 1);
    return d;
};

const weekStart = () => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    d.setHours(0, 0, 0, 0);
    return d;
};

const monthStart = () => {
    const d = new Date();
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
};

export const getAdminStats = async (req, res) => {
    try {
        console.log('[Admin] Stats requested by:', req.user?.email || req.user?._id);

        const today = todayStart();
        const weekAgo = weekStart();
        const monthAgo = monthStart();

        const [
            userCounts,
            activeSubs,
            planCounts,
            revenueData,
            cbtStats,
            studyStats,
            flashStats,
            streakCount,
            noteCount,
            dailySignups,
            topSubjects,
            recentUsers,
            recentTransactions,
            quizSessionCounts,
            flashcardDeckCount,
            classCount,
            reminderCount
        ] = await Promise.all([
            User.countDocuments(),
            User.countDocuments({ subscriptionStatus: 'active' }),
            User.aggregate([
                { $match: { subscriptionStatus: 'active' } },
                { $group: { _id: '$subscriptionPlan', count: { $sum: 1 } } }
            ]),
            Transaction.aggregate([
                { $match: { status: 'success' } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Promise.all([
                CBTResult.countDocuments(),
                CBTResult.countDocuments({ createdAt: { $gte: today } })
            ]),
            Promise.all([
                StudySession.countDocuments({ type: 'study' }),
                StudySession.countDocuments({ type: 'study', startTime: { $gte: today } })
            ]),
            FlashcardProgress.aggregate([
                { $group: { _id: null, total: { $sum: '$reviewCount' } } }
            ]),
            Streak.countDocuments({ currentStreak: { $gt: 0 } }),
            StudyNote.countDocuments(),
            User.aggregate([
                { $match: { createdAt: { $gte: weekAgo } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),
            CBTResult.aggregate([
                { $group: { _id: '$subject', count: { $sum: 1 }, avgAccuracy: { $avg: '$accuracy' } } },
                { $sort: { count: -1 } },
                { $limit: 10 }
            ]),
            User.find()
                .sort({ createdAt: -1 })
                .limit(10)
                .select('name email subscriptionStatus subscriptionPlan createdAt role'),
            Transaction.find({ status: 'success' })
                .populate('userId', 'name email')
                .sort({ createdAt: -1 })
                .limit(10),
            Promise.all([
                QuizSession.countDocuments(),
                QuizSession.countDocuments({ createdAt: { $gte: today } })
            ]),
            FlashCardDeck.countDocuments(),
            Class.countDocuments(),
            Reminder.countDocuments()
        ]);

        const usersToday = await User.countDocuments({ createdAt: { $gte: today } });
        const usersThisWeek = await User.countDocuments({ createdAt: { $gte: weekAgo } });
        const usersThisMonth = await User.countDocuments({ createdAt: { $gte: monthAgo } });

        const dailyCount = planCounts.find(p => p._id === 'daily')?.count || 0;
        const weeklyCount = planCounts.find(p => p._id === 'weekly')?.count || 0;
        const monthlyCount = planCounts.find(p => p._id === 'monthly')?.count || 0;
        console.log('[Admin] userCounts:', userCounts, 'cbt:', cbtStats, 'revenue:', revenueData);
        const totalUsers = Math.max(userCounts, 1);
        const conversionRate = ((activeSubs / totalUsers) * 100).toFixed(1);

        const revenueKobo = (revenueData[0]?.total || 0) * 100;
        const revenueNaira = (revenueKobo / 100).toFixed(2);

        const stats = {
            users: {
                total: userCounts,
                today: usersToday,
                thisWeek: usersThisWeek,
                thisMonth: usersThisMonth,
                activeSubscriptions: activeSubs,
                dailyPlans: dailyCount,
                weeklyPlans: weeklyCount,
                monthlyPlans: monthlyCount,
                conversionRate: conversionRate + '%'
            },
            revenue: {
                total: revenueKobo,
                formatted: `₦${Number(revenueNaira).toLocaleString()}`
            },
            activity: {
                totalCBT: cbtStats[0] || 0,
                cbtToday: cbtStats[1] || 0,
                totalStudySessions: studyStats[0] || 0,
                studySessionsToday: studyStats[1] || 0,
                totalFlashcardReviews: flashStats[0]?.total || 0,
                activeStreaks: streakCount,
                totalNotes: noteCount
            },
            charts: {
                dailySignups: dailySignups.map(d => ({ _id: d._id, count: d.count })),
                topSubjects: topSubjects.map(s => ({
                    _id: s._id,
                    count: s.count,
                    avgAccuracy: Math.round(s.avgAccuracy || 0)
                }))
            },
            recentUsers: recentUsers.map(u => ({
                _id: u._id,
                name: u.name,
                email: u.email,
                subscriptionStatus: u.subscriptionStatus,
                subscriptionPlan: u.subscriptionPlan,
                createdAt: u.createdAt,
                role: u.role
            })),
            recentTransactions: recentTransactions.map(t => ({
                _id: t._id,
                amount: t.amount,
                plan: t.plan,
                createdAt: t.createdAt,
                userId: t.userId ? { name: t.userId.name, email: t.userId.email } : undefined
            })),
            extra: {
                quizzes: {
                    totalSessions: quizSessionCounts?.[0] || 0,
                    sessionsToday: quizSessionCounts?.[1] || 0
                },
                content: {
                    totalNotes: noteCount,
                    flashcardDecks: flashcardDeckCount || 0
                },
                classes: {
                    totalClasses: classCount || 0,
                    totalReminders: reminderCount || 0
                }
            }
        };

        console.log('[Admin] Stats built successfully');
        res.json({ success: true, stats });
    } catch (err) {
        console.error('[Admin] getAdminStats error:', err.message);
        console.error('[Admin] Stack:', err.stack);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const getAdminUsers = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const search = (req.query.search || '').trim();
        const status = req.query.status || '';
        const plan = (req.query.plan || '').trim();
        const sort = (req.query.sort || 'newest').trim();

        const conditions = [];

        if (search) {
            conditions.push({
                $or: [
                    { email: { $regex: search, $options: 'i' } },
                    { name: { $regex: search, $options: 'i' } }
                ]
            });
        }

        if (status === 'active') {
            conditions.push({ subscriptionStatus: 'active' });
        } else if (status === 'free') {
            conditions.push({
                $or: [
                    { subscriptionStatus: 'free' },
                    { subscriptionStatus: { $exists: false } },
                    { subscriptionStatus: null }
                ]
            });
        } else if (status === 'expired') {
            conditions.push({ subscriptionStatus: 'expired' });
        }

        if (plan === 'daily') {
            conditions.push({ subscriptionPlan: 'daily', subscriptionStatus: 'active' });
        } else if (plan === 'weekly') {
            conditions.push({ subscriptionPlan: 'weekly', subscriptionStatus: 'active' });
        } else if (plan === 'monthly') {
            conditions.push({ subscriptionPlan: 'monthly', subscriptionStatus: 'active' });
        } else if (plan === 'free') {
            conditions.push({
                $or: [
                    { subscriptionStatus: { $ne: 'active' } },
                    { subscriptionPlan: null },
                    { subscriptionStatus: 'free' },
                    { subscriptionStatus: 'expired' }
                ]
            });
        } else if (plan === 'teacher') {
            conditions.push({ role: 'teacher' });
        }

        const filter = conditions.length > 0 ? { $and: conditions } : {};

        const sortObj =
            sort === 'oldest' ? { createdAt: 1 } :
                sort === 'name' ? { name: 1 } :
                    { createdAt: -1 };

        const [users, total] = await Promise.all([
            User.find(filter)
                .sort(sortObj)
                .skip((page - 1) * limit)
                .limit(limit)
                .select(
                    'name email subscriptionStatus subscriptionPlan subscriptionEnd aiUsageCount aiUsageLimit createdAt role phoneNumber teacherPlan teacherPlanEnd lastSeen banned firebaseUid isVerified'
                )
                .lean(),
            User.countDocuments(filter)
        ]);

        res.json({
            success: true,
            users,
            total,
            pages: Math.ceil(total / limit) || 1
        });
    } catch (err) {
        console.error('[Admin] getAdminUsers error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

const ADMIN_GRANT_PLANS = ['daily', 'weekly', 'monthly'];

export const grantPlan = async (req, res) => {
    try {
        const { id } = req.params;
        const { plan, days } = req.body;

        const planKey = ADMIN_GRANT_PLANS.includes(plan) ? plan : 'monthly';
        const planConfig = PLANS[planKey];
        const durationDays = Math.max(1, parseInt(days, 10) || planConfig.durationDays || 30);

        const now = new Date();
        const end = new Date(now);
        end.setDate(end.getDate() + durationDays);

        const updated = await User.findByIdAndUpdate(
            id,
            {
                $set: {
                    subscriptionStatus: 'active',
                    subscriptionPlan: planKey,
                    subscriptionStart: now,
                    subscriptionEnd: end,
                    aiUsageCount: 0,
                    aiUsageLimit: planConfig.aiLimit,
                    flashcardUsageCount: 0,
                    flashcardUsageLimit: planConfig.flashcardLimit,
                    noteUsageCount: 0,
                    noteUsageLimit: 999999,
                    quizUsageCount: 0,
                    quizUsageLimit: 999999,
                }
            },
            { new: true }
        );

        if (!updated) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        res.json({
            success: true,
            message: `Granted ${planKey} plan for ${durationDays} days`,
            user: {
                email: updated.email,
                subscriptionPlan: updated.subscriptionPlan,
                subscriptionEnd: updated.subscriptionEnd
            }
        });
    } catch (err) {
        console.error('[Admin] grantPlan error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const getOnlineUsers = async (req, res) => {
    try {
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const onlineUsers = await User.find({
            lastSeen: { $gte: fiveMinutesAgo },
            role: { $ne: 'admin' }
        })
            .select('name email subscriptionStatus subscriptionPlan lastSeen avatar role')
            .sort({ lastSeen: -1 })
            .lean();
        res.json({ success: true, users: onlineUsers, count: onlineUsers.length });
    } catch (err) {
        console.error('[Admin] getOnlineUsers error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

// Users who have been active (logged in) today, based on lastSeen
export const getTodayLogins = async (req, res) => {
    try {
        const startOfDay = todayStart();
        const users = await User.find({
            lastSeen: { $gte: startOfDay }
        })
            .select('name email subscriptionStatus subscriptionPlan lastSeen role avatar firebaseUid')
            .sort({ lastSeen: -1 })
            .lean();

        const syncedUsers = await Promise.all(
            (users || []).map(async (u) => {
                if (!u.firebaseUid || u.role === 'teacher') return u;
                const currentUser = await User.findById(u._id);
                if (!currentUser) return u;
                const updated = await syncRoleFromFirestore(u.firebaseUid, currentUser);
                return { ...u, role: updated.role };
            })
        );

        res.json({
            success: true,
            count: syncedUsers.length,
            users: syncedUsers
        });
    } catch (err) {
        console.error('[Admin] getTodayLogins error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

// Paginated logins list based on users seen in dashboard/auth middleware.
// Query: period = all | today | yesterday | last7 | last30 (filters lastSeen window).
export const getDashboardLogins = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
        const search = String(req.query.search || '').trim();
        const rawPeriod = String(req.query.period || 'all').toLowerCase();
        const period = ['all', 'today', 'yesterday', 'last7', 'last30'].includes(rawPeriod) ? rawPeriod : 'all';

        let lastSeenCond;
        switch (period) {
            case 'today':
                lastSeenCond = { $gte: todayStart() };
                break;
            case 'yesterday':
                lastSeenCond = { $gte: yesterdayStart(), $lt: todayStart() };
                break;
            case 'last7':
                lastSeenCond = { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) };
                break;
            case 'last30':
                lastSeenCond = { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) };
                break;
            case 'all':
            default:
                lastSeenCond = { $ne: null };
                break;
        }

        const filter = search
            ? {
                $and: [
                    { lastSeen: lastSeenCond },
                    {
                        $or: [
                            { name: { $regex: search, $options: 'i' } },
                            { email: { $regex: search, $options: 'i' } },
                        ],
                    },
                ],
            }
            : { lastSeen: lastSeenCond };

        const [users, total] = await Promise.all([
            User.find(filter)
                .select('name email role subscriptionStatus subscriptionPlan lastSeen isVerified avatar firebaseUid')
                .sort({ lastSeen: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            User.countDocuments(filter),
        ]);

        const syncedUsers = await Promise.all(
            (users || []).map(async (u) => {
                if (!u.firebaseUid || u.role === 'teacher') return u;
                const currentUser = await User.findById(u._id);
                if (!currentUser) return u;
                const updated = await syncRoleFromFirestore(u.firebaseUid, currentUser);
                return { ...u, role: updated.role };
            })
        );

        res.json({
            success: true,
            users: syncedUsers,
            total,
            page,
            pages: Math.max(1, Math.ceil(total / limit)),
            period,
        });
    } catch (err) {
        console.error('[Admin] getDashboardLogins error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const setUserVerification = async (req, res) => {
    try {
        const { id } = req.params;
        const { isVerified } = req.body || {};
        if (typeof isVerified !== 'boolean') {
            return res.status(400).json({ success: false, error: 'isVerified must be boolean' });
        }

        const user = await User.findByIdAndUpdate(
            id,
            { $set: { isVerified } },
            { new: true }
        ).select('name email role isVerified');

        if (!user) return res.status(404).json({ success: false, error: 'User not found' });

        res.json({ success: true, user });
    } catch (err) {
        console.error('[Admin] setUserVerification error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const getUserActivity = async (req, res) => {
    try {
        const { id } = req.params;

        const [
            user,
            cbtResults,
            studySessions,
            flashcardProgress,
            streak,
            notes,
            transactions
        ] = await Promise.all([
            User.findById(id)
                .select('name email phoneNumber subscriptionStatus subscriptionPlan subscriptionEnd aiUsageCount aiUsageLimit aiCredits flashcardUsageCount flashcardUsageLimit createdAt lastSeen examTarget subjects avatar')
                .lean(),
            CBTResult.find({ studentId: userId(id) }).sort({ takenAt: -1 }).limit(20).lean(),
            StudySession.find({ userId: userId(id) }).sort({ startTime: -1 }).limit(20).lean(),
            FlashcardProgress.find({ studentId: userId(id) }).sort({ updatedAt: -1 }).limit(20).lean(),
            Streak.findOne({ studentId: userId(id) }).lean(),
            StudyNote.find({ userId: userId(id) }).sort({ createdAt: -1 }).limit(10).select('title subject createdAt').lean(),
            Transaction.find({ userId: userId(id), status: 'success' }).sort({ createdAt: -1 }).lean()
        ]);

        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        // StudySession duration is in minutes
        const totalStudyTimeMinutes = studySessions.reduce((sum, s) => sum + (s.duration || 0), 0);
        const avgCBTAccuracy = cbtResults.length > 0
            ? Math.round(cbtResults.reduce((sum, r) => sum + (r.accuracy || 0), 0) / cbtResults.length)
            : 0;

        const subjectBreakdown = cbtResults.reduce((acc, r) => {
            const subj = r.subject || 'Unknown';
            if (!acc[subj]) acc[subj] = { count: 0, totalAccuracy: 0 };
            acc[subj].count++;
            acc[subj].totalAccuracy += r.accuracy || 0;
            return acc;
        }, {});

        const subjects = Object.entries(subjectBreakdown).map(([subject, data]) => ({
            subject,
            attempts: data.count,
            avgAccuracy: Math.round(data.totalAccuracy / data.count)
        })).sort((a, b) => b.attempts - a.attempts);

        res.json({
            success: true,
            user,
            stats: {
                totalCBT: cbtResults.length,
                avgCBTAccuracy,
                totalStudyTime: totalStudyTimeMinutes,
                totalNotes: notes.length,
                totalTransactions: transactions.length,
                currentStreak: streak?.currentStreak || 0,
                longestStreak: streak?.longestStreak || 0,
                flashcardsReviewed: flashcardProgress.length,
                subjectBreakdown: subjects
            },
            recentCBT: cbtResults.slice(0, 10),
            recentSessions: studySessions.slice(0, 10).map(s => ({
                ...s,
                subject: s.title,
                durationSeconds: (s.duration || 0) * 60,
                createdAt: s.startTime || s.createdAt
            })),
            notes,
            transactions
        });
    } catch (err) {
        console.error('[Admin] getUserActivity error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

/** Return a user's study maps and detailed map interaction history. */
export const getUserStudyMapActivity = async (req, res) => {
    try {
        const { id } = req.params;
        const user = await User.findById(id).select('_id firebaseUid').lean();
        if (!user) return res.status(404).json({ success: false, error: 'User not found' });

        const ownerIds = [user._id?.toString(), user.firebaseUid].filter(Boolean);
        const [paths, interactions] = await Promise.all([
            StudyPath.find({ userId: { $in: ownerIds } }).sort({ updatedAt: -1 }).lean(),
            UserActivity.find({
                userId: userId(id),
                type: { $in: ['study_map_opened', 'study_node_opened', 'study_node_completed', 'study_challenge_submitted'] }
            }).sort({ createdAt: -1 }).limit(250).select('type title subtitle metadata createdAt').lean()
        ]);

        res.json({
            success: true,
            maps: paths.map((path) => ({
                topicId: path.topicId,
                title: path.title,
                courseCode: path.courseCode,
                currentProgress: path.currentProgress || 0,
                completed: Boolean(path.completed),
                isActive: Boolean(path.isActive),
                nodeCount: path.nodes?.length || 0,
                nodes: (path.nodes || []).map((node) => ({
                    id: node.id,
                    title: node.title,
                    status: node.status,
                    contentStatus: node.contentStatus,
                    sourcePages: node.sourcePages || []
                })),
                challenge: {
                    status: path.challenge?.status || 'locked',
                    attempts: (path.challenge?.attempts || []).map((attempt) => ({
                        score: attempt.score,
                        total: attempt.total,
                        passed: attempt.passed,
                        takenAt: attempt.takenAt,
                        missedNodeIds: attempt.missedNodeIds || []
                    }))
                },
                createdAt: path.createdAt,
                updatedAt: path.updatedAt
            })),
            interactions
        });
    } catch (err) {
        console.error('[Admin] getUserStudyMapActivity error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

/** Return recent page/route views for a given user */
export const getUserPageViews = async (req, res) => {
    try {
        const { id } = req.params;
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));

        const exists = await User.findById(id).select('_id').lean();
        if (!exists) return res.status(404).json({ success: false, error: 'User not found' });

        const views = await UserActivity.find({ userId: userId(id), type: 'page_view' })
            .sort({ createdAt: -1 })
            .limit(limit)
            .select('title subtitle metadata createdAt')
            .lean();

        // Aggregate by route: count & last visited
        const routeMap = new Map();
        for (const v of views) {
            const route = (v.metadata?.route || v.title || '').toString();
            if (!routeMap.has(route)) {
                routeMap.set(route, { route, label: v.title, count: 0, lastVisited: v.createdAt });
            }
            const entry = routeMap.get(route);
            entry.count++;
            if (new Date(v.createdAt) > new Date(entry.lastVisited)) {
                entry.lastVisited = v.createdAt;
            }
        }

        const routes = Array.from(routeMap.values()).sort((a, b) => b.count - a.count);

        res.json({ success: true, views, routes, total: views.length });
    } catch (err) {
        console.error('[Admin] getUserPageViews error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

/** UTC day bounds for YYYY-MM-DD */
const utcDayBounds = (dayKey) => {
    const start = new Date(`${dayKey}T00:00:00.000Z`);
    const end = new Date(`${dayKey}T23:59:59.999Z`);
    return { start, end };
};

export const getUserActivityDays = async (req, res) => {
    try {
        const { id } = req.params;
        const limit = Math.min(365, Math.max(1, parseInt(req.query.limit, 10) || 120));

        const exists = await User.findById(id).select('_id').lean();
        if (!exists) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        const rows = await UserDailyActivity.find({ userId: userId(id) })
            .sort({ dayKey: -1 })
            .limit(limit)
            .select('dayKey firstAt lastAt')
            .lean();

        res.json({
            success: true,
            days: rows.map((r) => ({
                dayKey: r.dayKey,
                firstAt: r.firstAt,
                lastAt: r.lastAt
            }))
        });
    } catch (err) {
        console.error('[Admin] getUserActivityDays error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

/**
 * Per-day merged timeline: session pings (from auth middleware) plus product events
 * (CBT, study, quizzes, payments, notes, flashcards, reminders, library, AI chats).
 */
export const getUserActivityDay = async (req, res) => {
    try {
        const { id } = req.params;
        const raw = String(req.query.date || '').trim().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid date. Use date=YYYY-MM-DD (UTC calendar day).'
            });
        }

        const { start, end } = utcDayBounds(raw);
        const uid = userId(id);

        const user = await User.findById(id).select('name email').lean();
        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        const [
            dailyPing,
            cbt,
            studySessions,
            quizSessions,
            transactions,
            notes,
            flashRows,
            reminders,
            chats,
            libraryDocs
        ] = await Promise.all([
            UserDailyActivity.findOne({ userId: uid, dayKey: raw }).lean(),
            CBTResult.find({ studentId: uid, takenAt: { $gte: start, $lte: end } })
                .sort({ takenAt: 1 })
                .lean(),
            StudySession.find({ userId: uid, startTime: { $gte: start, $lte: end } })
                .sort({ startTime: 1 })
                .lean(),
            QuizSession.find({ userId: uid, createdAt: { $gte: start, $lte: end } })
                .sort({ createdAt: 1 })
                .lean(),
            Transaction.find({ userId: uid, createdAt: { $gte: start, $lte: end } })
                .sort({ createdAt: 1 })
                .lean(),
            StudyNote.find({ userId: uid, createdAt: { $gte: start, $lte: end } })
                .sort({ createdAt: 1 })
                .select('title subject createdAt')
                .lean(),
            FlashcardProgress.find({
                studentId: uid,
                $or: [
                    { updatedAt: { $gte: start, $lte: end } },
                    { lastReviewed: { $gte: start, $lte: end } }
                ]
            })
                .sort({ updatedAt: 1 })
                .limit(400)
                .lean(),
            Reminder.find({ userId: uid, createdAt: { $gte: start, $lte: end } })
                .sort({ createdAt: 1 })
                .lean(),
            ChatHistory.find({ userId: uid, updatedAt: { $gte: start, $lte: end } })
                .sort({ updatedAt: 1 })
                .select('title subject updatedAt')
                .lean(),
            LibraryMaterial.find({
                userId: uid,
                $or: [
                    { createdAt: { $gte: start, $lte: end } },
                    { updatedAt: { $gte: start, $lte: end } }
                ]
            })
                .sort({ updatedAt: 1 })
                .limit(200)
                .lean()
        ]);

        const timeline = [];

        if (dailyPing) {
            timeline.push({
                at: dailyPing.firstAt,
                kind: 'app_session',
                label: 'First authenticated activity (session start)',
                detail: { lastAt: dailyPing.lastAt }
            });
            if (
                dailyPing.lastAt &&
                dailyPing.firstAt &&
                new Date(dailyPing.lastAt).getTime() - new Date(dailyPing.firstAt).getTime() > 60 * 1000
            ) {
                timeline.push({
                    at: dailyPing.lastAt,
                    kind: 'app_session',
                    label: 'Last authenticated activity',
                    detail: {}
                });
            }
        }

        cbt.forEach((r) => {
            timeline.push({
                at: r.takenAt,
                kind: 'cbt',
                label: `CBT · ${r.subject || 'Practice'} (${r.examType || '—'})`,
                detail: {
                    accuracy: r.accuracy,
                    questions: r.totalQuestions,
                    id: r._id
                }
            });
        });

        studySessions.forEach((s) => {
            timeline.push({
                at: s.startTime || s.createdAt,
                kind: 'study',
                label: `${s.type === 'break' ? 'Break' : 'Study'} · ${s.title || 'Session'}`,
                detail: { minutes: s.duration, id: s._id }
            });
        });

        quizSessions.forEach((q) => {
            timeline.push({
                at: q.createdAt,
                kind: 'quiz',
                label: `Quiz · ${q.title || 'Session'} (${q.questionCount ?? 0} Q)`,
                detail: { questionType: q.questionType, id: q._id }
            });
        });

        transactions.forEach((t) => {
            timeline.push({
                at: t.createdAt,
                kind: 'payment',
                label: `Payment · ${t.plan || 'plan'} (${t.status || '—'})`,
                detail: {
                    amount: t.amount,
                    reference: t.reference,
                    id: t._id
                }
            });
        });

        notes.forEach((n) => {
            timeline.push({
                at: n.createdAt,
                kind: 'note',
                label: `Note · ${n.title || 'Untitled'}${n.subject ? ` (${n.subject})` : ''}`,
                detail: { id: n._id }
            });
        });

        flashRows.forEach((f) => {
            const at = f.lastReviewed && new Date(f.lastReviewed) >= start && new Date(f.lastReviewed) <= end
                ? f.lastReviewed
                : f.updatedAt;
            timeline.push({
                at,
                kind: 'flashcard',
                label: `Flashcard review · ${f.topic || f.subject || 'card'}`,
                detail: { status: f.status, reviewCount: f.reviewCount, id: f._id }
            });
        });

        reminders.forEach((r) => {
            timeline.push({
                at: r.createdAt,
                kind: 'reminder',
                label: `Reminder created · ${r.title}`,
                detail: { type: r.type, id: r._id }
            });
        });

        chats.forEach((c) => {
            timeline.push({
                at: c.updatedAt,
                kind: 'ai_chat',
                label: `AI chat · ${c.title || 'Chat'}${c.subject ? ` · ${c.subject}` : ''}`,
                detail: { id: c._id }
            });
        });

        libraryDocs.forEach((l) => {
            if (l.createdAt >= start && l.createdAt <= end) {
                timeline.push({
                    at: l.createdAt,
                    kind: 'library',
                    label: `Library added · ${l.title}`,
                    detail: { id: l._id }
                });
            }
            if (
                l.updatedAt &&
                l.updatedAt > l.createdAt &&
                l.updatedAt >= start &&
                l.updatedAt <= end
            ) {
                timeline.push({
                    at: l.updatedAt,
                    kind: 'library',
                    label: `Library activity · ${l.title}`,
                    detail: { id: l._id, readProgress: l.readProgress }
                });
            }
        });

        timeline.sort((a, b) => new Date(a.at) - new Date(b.at));

        res.json({
            success: true,
            user,
            date: raw,
            dayBoundaryUtc: true,
            dailySession: dailyPing
                ? { firstAt: dailyPing.firstAt, lastAt: dailyPing.lastAt, dayKey: dailyPing.dayKey }
                : null,
            timeline,
            counts: {
                cbt: cbt.length,
                studySessions: studySessions.length,
                quizzes: quizSessions.length,
                payments: transactions.length,
                notes: notes.length,
                flashcards: flashRows.length,
                reminders: reminders.length,
                aiChats: chats.length,
                library: libraryDocs.length
            }
        });
    } catch (err) {
        console.error('[Admin] getUserActivityDay error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const getMetricUsers = async (req, res) => {
    try {
        const { metric, filter } = req.query;
        const today = todayStart();
        let users = [];

        if (metric === 'cbt') {
            const match = filter === 'today' ? { takenAt: { $gte: today } } : {};
            const results = await CBTResult.find(match)
                .sort({ takenAt: -1 })
                .populate('studentId', 'name email subscriptionStatus subscriptionPlan avatar lastSeen')
                .lean();

            const userMap = {};
            results.forEach(r => {
                if (!r.studentId) return;
                const uid = r.studentId._id.toString();
                if (!userMap[uid]) {
                    userMap[uid] = {
                        user: r.studentId,
                        count: 0,
                        lastActivity: r.takenAt,
                        details: []
                    };
                }
                userMap[uid].count++;
                userMap[uid].lastActivity = r.takenAt;
                userMap[uid].details.push({
                    subject: r.subject,
                    accuracy: r.accuracy,
                    total: r.totalQuestions,
                    date: r.takenAt
                });
            });
            users = Object.values(userMap).sort((a, b) =>
                new Date(b.lastActivity) - new Date(a.lastActivity)
            );
        } else if (metric === 'sessions') {
            const match = filter === 'today'
                ? { type: 'study', startTime: { $gte: today } }
                : { type: 'study' };

            const sessions = await StudySession.find(match)
                .sort({ startTime: -1 })
                .populate('userId', 'name email subscriptionStatus subscriptionPlan avatar lastSeen')
                .lean();

            const userMap = {};
            sessions.forEach(s => {
                if (!s.userId) return;
                const uid = s.userId._id.toString();
                if (!userMap[uid]) {
                    userMap[uid] = {
                        user: s.userId,
                        count: 0,
                        totalMinutes: 0,
                        lastActivity: s.startTime || s.createdAt,
                        details: []
                    };
                }
                userMap[uid].count++;
                userMap[uid].totalMinutes += s.duration || 0;
                userMap[uid].lastActivity = s.startTime || s.createdAt;
                userMap[uid].details.push({
                    subject: s.title || 'General',
                    duration: s.duration || 0,
                    date: s.startTime || s.createdAt
                });
            });
            users = Object.values(userMap).sort((a, b) =>
                new Date(b.lastActivity) - new Date(a.lastActivity)
            );
        } else if (metric === 'flashcards') {
            const reviewed = await FlashcardProgress.find({ reviewCount: { $gt: 0 } })
                .sort({ updatedAt: -1 })
                .populate('studentId', 'name email subscriptionStatus subscriptionPlan avatar lastSeen')
                .lean();

            const userMap = {};
            reviewed.forEach(f => {
                if (!f.studentId) return;
                const uid = f.studentId._id.toString();
                if (!userMap[uid]) {
                    userMap[uid] = {
                        user: f.studentId,
                        count: 0,
                        mastered: 0,
                        lastActivity: f.updatedAt || f.lastReviewed,
                        details: []
                    };
                }
                userMap[uid].count += f.reviewCount || 0;
                if (f.status === 'mastered') userMap[uid].mastered++;
            });
            users = Object.values(userMap).sort((a, b) =>
                new Date(b.lastActivity || 0) - new Date(a.lastActivity || 0)
            );
        } else if (metric === 'streaks') {
            const streaks = await Streak.find({ currentStreak: { $gt: 0 } })
                .sort({ currentStreak: -1 })
                .populate('studentId', 'name email subscriptionStatus subscriptionPlan avatar lastSeen')
                .lean();

            users = streaks
                .filter(s => s.studentId)
                .map(s => ({
                    user: s.studentId,
                    count: s.currentStreak,
                    longestStreak: s.longestStreak || 0,
                    lastActivity: s.lastActivityDate,
                    details: []
                }));
        }

        res.json({ success: true, users, metric, filter });
    } catch (err) {
        console.error('[Admin] getMetricUsers error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const deleteUser = async (req, res) => {
    try {
        const { id } = req.params;

        if (req.user._id.toString() === id) {
            return res.status(400).json({ success: false, error: 'You cannot delete yourself' });
        }

        const deleted = await User.findByIdAndDelete(id);
        if (!deleted) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        // Clean up leaderboard, statistics and streak references
        await Promise.all([
            UserProgress.deleteOne({ userId: deleted.firebaseUid }),
            UserStats.deleteOne({ userId: id }),
            Streak.deleteOne({ studentId: id })
        ]);

        res.json({ success: true, message: 'User deleted' });
    } catch (err) {
        console.error('[Admin] deleteUser error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

const csvEscape = (val) => {
    const s = String(val ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
};

// ── Full dashboard stats (admin UI v2) ───────────────────────────────────────
export const getFullDashboardStats = async (req, res) => {
    try {
        const now = new Date();
        const todayStartD = new Date(now);
        todayStartD.setHours(0, 0, 0, 0);
        const weekStartD = new Date(now);
        weekStartD.setDate(weekStartD.getDate() - 7);
        weekStartD.setHours(0, 0, 0, 0);
        const monthStartD = new Date(now.getFullYear(), now.getMonth(), 1);
        monthStartD.setHours(0, 0, 0, 0);
        const thirtyDaysAgo = new Date(now);
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        const eightyFourDaysAgo = new Date(now);
        eightyFourDaysAgo.setDate(eightyFourDaysAgo.getDate() - 84);

        const txSuccess = { status: 'success' };

        const [
            totalUsers,
            todayUsers,
            weekUsers,
            monthUsers,
            paidUsers,
            teacherUsers,
            pwaUsers,
            totalRevenue,
            weekRevenue,
            monthRevenue,
            revenueByPlan,
            weeklyRevenueAgg,
            userGrowth,
            totalCBT,
            weekCBT,
            avgAccuracy,
            totalFiles,
            totalStorageAgg,
            failedPayments,
            aiUsageAgg,
            libByRole,
            subjectMastery,
            killerQuestions,
            streakDistribution,
            subBreakdown,
            flaggedExplanations,
            contentBreakdown,
            examTypesBreakdown,
            featCounts
        ] = await Promise.all([
            User.countDocuments(),
            User.countDocuments({ createdAt: { $gte: todayStartD } }),
            User.countDocuments({ createdAt: { $gte: weekStartD } }),
            User.countDocuments({ createdAt: { $gte: monthStartD } }),
            User.countDocuments({ subscriptionStatus: 'active' }),
            User.countDocuments({ role: 'teacher' }),
            User.countDocuments({ isPWA: true }),
            Transaction.aggregate([
                { $match: txSuccess },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Transaction.aggregate([
                { $match: { ...txSuccess, createdAt: { $gte: weekStartD } } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Transaction.aggregate([
                { $match: { ...txSuccess, createdAt: { $gte: monthStartD } } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Transaction.aggregate([
                { $match: txSuccess },
                { $group: { _id: '$plan', total: { $sum: '$amount' }, count: { $sum: 1 } } }
            ]),
            Transaction.aggregate([
                { $match: { ...txSuccess, createdAt: { $gte: eightyFourDaysAgo } } },
                {
                    $group: {
                        _id: { y: { $isoWeekYear: '$createdAt' }, w: { $isoWeek: '$createdAt' } },
                        total: { $sum: '$amount' },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { '_id.y': 1, '_id.w': 1 } }
            ]),
            User.aggregate([
                { $match: { createdAt: { $gte: thirtyDaysAgo } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),
            CBTResult.countDocuments(),
            CBTResult.countDocuments({ createdAt: { $gte: weekStartD } }),
            CBTResult.aggregate([{ $group: { _id: null, avg: { $avg: '$accuracy' } } }]),
            LibraryMaterial.countDocuments(),
            LibraryMaterial.aggregate([{ $group: { _id: null, total: { $sum: '$fileSize' } } }]),
            Transaction.countDocuments({ status: 'failed' }),
            User.aggregate([{ $group: { _id: null, total: { $sum: '$aiUsageCount' } } }]),
            LibraryMaterial.aggregate([
                {
                    $lookup: {
                        from: 'users',
                        localField: 'userId',
                        foreignField: '_id',
                        as: 'u'
                    }
                },
                { $unwind: { path: '$u', preserveNullAndEmptyArrays: true } },
                {
                    $group: {
                        _id: { $ifNull: ['$u.role', 'unknown'] },
                        bytes: { $sum: '$fileSize' },
                        files: { $sum: 1 }
                    }
                }
            ]),
            CBTResult.aggregate([
                { $group: { _id: '$subject', avgScore: { $avg: '$accuracy' }, count: { $sum: 1 } } },
                { $sort: { avgScore: 1 } }
            ]),
            CBTResult.aggregate([
                { $unwind: '$answers' },
                {
                    $group: {
                        _id: '$answers.question',
                        questionId: { $first: '$answers.questionId' },
                        subject: { $first: '$subject' },
                        attempts: { $sum: 1 },
                        fails: { $sum: { $cond: [{ $eq: ['$answers.isCorrect', false] }, 1, 0] } }
                    }
                },
                { $match: { attempts: { $gte: 2 } } },
                {
                    $project: {
                        question: '$_id',
                        questionId: 1,
                        subject: 1,
                        attempts: 1,
                        fails: 1,
                        failRate: { $multiply: [{ $divide: ['$fails', '$attempts'] }, 100] }
                    }
                },
                { $sort: { failRate: -1 } },
                { $limit: 10 }
            ]),
            Streak.aggregate([
                {
                    $project: {
                        range: {
                            $cond: [
                                { $eq: ['$currentStreak', 0] }, '0 day',
                                { $cond: [
                                    { $lte: ['$currentStreak', 2] }, '1-2 days',
                                    { $cond: [
                                        { $lte: ['$currentStreak', 6] }, '3-6 days',
                                        '7+ days'
                                    ]}
                                ]}
                            ]
                        }
                    }
                },
                { $group: { _id: '$range', count: { $sum: 1 } } }
            ]),
            User.aggregate([
                { $group: { _id: '$subscriptionStatus', count: { $sum: 1 } } }
            ]),
            ExplanationCache.find({ downvotes: { $gt: 0 } })
                .sort({ downvotes: -1 })
                .limit(10)
                .lean(),
            LibraryMaterial.aggregate([
                {
                    $group: {
                        _id: {
                            $let: {
                                vars: {
                                    parts: { $split: [{ $ifNull: ['$fileName', ''] }, '.'] }
                                },
                                in: {
                                    $cond: [
                                        { $eq: [{ $size: '$$parts' }, 1] },
                                        'unknown',
                                        { $toLower: { $arrayElemAt: ['$$parts', -1] } }
                                    ]
                                }
                            }
                        },
                        count: { $sum: 1 },
                        size: { $sum: '$fileSize' }
                    }
                }
            ]),
            CBTResult.aggregate([
                { $group: { _id: '$examType', count: { $sum: 1 } } }
            ]),
            Promise.all([
                CBTResult.countDocuments(),
                StudyNote.countDocuments(),
                FlashcardProgress.countDocuments(),
                ChatHistory.countDocuments(),
                StudySession.countDocuments(),
                Reminder.countDocuments()
            ])
        ]);

        const freeUsers = Math.max(0, totalUsers - paidUsers);

        const topStudents = await UserProgress.find()
            .sort({ xp: -1 })
            .limit(10)
            .lean();
        const progressIds = topStudents.map((s) => s.userId).filter(Boolean);
        const topStudentUsers = await User.find({ firebaseUid: { $in: progressIds } })
            .select('firebaseUid name email subscriptionPlan subscriptionStatus role teacherPlan')
            .lean();
        const topStudentMap = Object.fromEntries(topStudentUsers.map((u) => [u.firebaseUid, u]));
        const topStudentsData = topStudents.map((s) => ({
            ...s,
            user: topStudentMap[s.userId] || null
        }));

        const teacherUsageRows = await User.find({ teacherUsage: { $exists: true } })
            .select('teacherUsage')
            .lean();
        const teacherToolTotals = {};
        for (const row of teacherUsageRows) {
            if (!row.teacherUsage) continue;
            for (const [k, v] of Object.entries(row.teacherUsage)) {
                teacherToolTotals[k] = (teacherToolTotals[k] || 0) + (Number(v) || 0);
            }
        }

        const weeklyRevenue = weeklyRevenueAgg.map((r) => ({
            _id: `W${r._id.w}`,
            y: r._id.y,
            w: r._id.w,
            total: r.total * 100,
            count: r.count
        }));

        res.json({
            users: {
                total: totalUsers,
                today: todayUsers,
                week: weekUsers,
                month: monthUsers,
                paid: paidUsers,
                free: freeUsers,
                teachers: teacherUsers,
                pwa: pwaUsers
            },
            revenue: {
                total: (totalRevenue[0]?.total || 0) * 100,
                week: (weekRevenue[0]?.total || 0) * 100,
                month: (monthRevenue[0]?.total || 0) * 100,
                byPlan: revenueByPlan.map(p => ({ ...p, total: p.total * 100 })),
                weekly: weeklyRevenue
            },
            cbt: {
                total: totalCBT,
                week: weekCBT,
                avgScore: Math.round(avgAccuracy[0]?.avg || 0)
            },
            library: {
                files: totalFiles,
                storage: totalStorageAgg[0]?.total || 0,
                byRole: libByRole
            },
            failedPayments,
            topStudents: topStudentsData,
            userGrowth,
            teacherToolTotals,
            aiUsageTotal: aiUsageAgg[0]?.total || 0,
            analytics: {
                subjectMastery,
                killerQuestions,
                streakDistribution,
                subBreakdown,
                flaggedExplanations,
                contentBreakdown,
                examTypesBreakdown,
                featurePopularity: [
                    { name: 'CBT Practice', count: featCounts[0] || 0 },
                    { name: 'Study Notes', count: featCounts[1] || 0 },
                    { name: 'Flashcards', count: featCounts[2] || 0 },
                    { name: 'AI Chats', count: featCounts[3] || 0 },
                    { name: 'Sessions', count: featCounts[4] || 0 },
                    { name: 'Reminders', count: featCounts[5] || 0 }
                ]
            }
        });
    } catch (err) {
        console.error('[Admin Stats]', err);
        res.status(500).json({ error: err.message });
    }
};

// ── Study engagement dashboard ──────────────────────────────────────────────
export const getStudyEngagementStats = async (req, res) => {
    try {
        const now = new Date();
        const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        const launchPath = await StudyPath.findOne().sort({ createdAt: 1 }).select('createdAt').lean();
        const launchDate = launchPath?.createdAt || null;
        const sinceLaunch = req.query.sinceLaunch === 'true';
        const studyPathCreatedAfter = req.query.studyPathCreatedAfter ? new Date(req.query.studyPathCreatedAfter) : new Date('2026-11-03T00:00:00.000Z');
        const validStudyPathCreatedAfter = Number.isNaN(studyPathCreatedAfter.getTime()) ? new Date('2026-11-03T00:00:00.000Z') : studyPathCreatedAfter;
        const studyPathCreatedBefore = req.query.studyPathCreatedBefore ? new Date(req.query.studyPathCreatedBefore) : now;
        const validStudyPathCreatedBefore = Number.isNaN(studyPathCreatedBefore.getTime()) ? now : studyPathCreatedBefore;
        const endExclusive = new Date(Date.UTC(validStudyPathCreatedBefore.getUTCFullYear(), validStudyPathCreatedBefore.getUTCMonth(), validStudyPathCreatedBefore.getUTCDate() + 1));
        const scopedUserIds = sinceLaunch && launchDate
            ? await User.find({ createdAt: { $gte: launchDate } }).distinct('_id')
            : sinceLaunch ? [] : null;
        const scopedStringIds = scopedUserIds?.map(String);
        const scopeMatch = scopedUserIds ? { $in: scopedStringIds } : { $regex: /^[a-fA-F0-9]{24}$/ };
        const cbtUserMatch = scopedUserIds ? { $in: scopedUserIds } : { $type: 'objectId' };
        const paidFilter = { $or: [
            { subscriptionStatus: 'active', subscriptionEnd: { $gt: now } },
            { role: 'teacher', teacherPlan: { $ne: 'free' }, teacherPlanEnd: { $gt: now } },
            { is_paid: true }
        ] };
        const scopedPaidFilter = scopedUserIds ? { $and: [paidFilter, { _id: { $in: scopedUserIds } }] } : paidFilter;
        const [totalUsers, activePaths, completedPathActivity, cbtActivity, flashcardActivity,
            usersWithPaths, paidCount, freeLimitEvents, cbtResultCount, cbtWithUserIdCount, studyPathCreationSummary, rawStudyPathFunnel] = await Promise.all([
            scopedUserIds ? scopedUserIds.length : User.countDocuments(),
            StudyPath.aggregate([
                { $match: { userId: scopeMatch } },
                { $group: { _id: '$userId', last: { $max: { $ifNull: ['$updatedAt', '$createdAt'] } } } }
            ]),
            StudyPath.aggregate([
                { $match: { userId: scopeMatch, 'nodes.status': 'completed' } },
                { $project: { userId: 1, completed: { $size: { $filter: { input: '$nodes', as: 'node', cond: { $eq: ['$$node.status', 'completed'] } } } }, at: { $ifNull: ['$updatedAt', '$createdAt'] } } },
                { $group: { _id: '$userId', completedNodes: { $sum: '$completed' }, last: { $max: '$at' } } }
            ]),
            CBTResult.aggregate([
                { $match: { examType: 'AI_STUDY', studentId: cbtUserMatch } },
                { $group: { _id: '$studentId', last: { $max: { $ifNull: ['$takenAt', '$createdAt'] } } } }
            ]),
            FlashcardProgress.aggregate([
                { $match: { reviewCount: { $gt: 0 }, lastReviewed: { $type: 'date' }, ...(scopedUserIds ? { studentId: { $in: scopedUserIds } } : {}) } },
                { $group: { _id: '$studentId', last: { $max: '$lastReviewed' } } }
            ]),
            StudyPath.aggregate([
                { $match: { userId: scopeMatch } },
                { $group: { _id: '$userId', studyPaths: { $sum: 1 }, nodesCompleted: { $sum: { $size: { $filter: { input: '$nodes', as: 'node', cond: { $eq: ['$$node.status', 'completed'] } } } } }, lastPathActivity: { $max: { $ifNull: ['$updatedAt', '$createdAt'] } } } },
                { $lookup: { from: 'users', let: { uid: { $toObjectId: '$_id' } }, pipeline: [{ $match: { $expr: { $eq: ['$_id', '$$uid'] } } }, { $project: { name: 1, email: 1, role: 1, subscriptionStatus: 1, subscriptionPlan: 1, subscriptionEnd: 1, teacherPlan: 1, teacherPlanEnd: 1, is_paid: 1 } }], as: 'user' } },
                { $unwind: '$user' }
            ]),
            User.countDocuments(scopedPaidFilter),
            PaywallEvent.distinct('userId', { action: 'PAYWALL_TRIGGERED', 'context.feature': 'study_map', 'context.total_maps_created': { $gte: 3 }, ...(scopedUserIds ? { userId: { $in: scopedUserIds } } : {}) }),
            CBTResult.countDocuments(),
            CBTResult.countDocuments({ studentId: { $type: 'objectId' } }),
            StudyPath.aggregate([
                { $match: { createdAt: { $gte: validStudyPathCreatedAfter, $lt: endExclusive } } },
                { $group: {
                    _id: { $eq: ['$topicId', 'demo-research-methods-statistics-university'] },
                    paths: { $sum: 1 },
                    users: { $addToSet: '$userId' },
                    completedLesson1: { $sum: { $cond: [{ $eq: [{ $arrayElemAt: ['$nodes.status', 0] }, 'completed'] }, 1, 0] } }
                } },
                { $project: { paths: 1, users: { $size: '$users' }, completedLesson1: 1 } }
            ]),
            FunnelEvent.aggregate([
                { $match: { createdAt: { $gte: validStudyPathCreatedAfter, $lt: endExclusive } } },
                { $group: { _id: '$event', total: { $sum: 1 }, users: { $addToSet: '$userId' } } },
                { $project: { total: 1, distinctUsers: { $size: '$users' } } }
            ])
        ]);

        const funnelEventNames = ['first_path_popup_shown', 'sample_path_clicked', 'upload_started', 'upload_completed', 'upload_failed'];
        const funnelEventStatsByName = new Map(rawStudyPathFunnel.map((row) => [row._id, row]));
        const studyPathFunnel = funnelEventNames.map((event) => {
            const row = funnelEventStatsByName.get(event);
            return { event, total: row?.total ?? 0, distinctUsers: row?.distinctUsers ?? 0 };
        });
        const popupUsers = studyPathFunnel[0]?.distinctUsers ?? 0;
        studyPathFunnel.forEach((row) => {
            row.percentOfPopupUsers = popupUsers ? Math.round(row.distinctUsers / popupUsers * 1000) / 10 : 0;
        });

        const activityByUser = new Map();
        const addActivity = (rows) => rows.forEach(({ _id, last }) => {
            if (!_id || !last) return;
            const key = String(_id);
            const value = new Date(last);
            if (!activityByUser.has(key) || activityByUser.get(key) < value) activityByUser.set(key, value);
        });
        addActivity(activePaths);
        addActivity(completedPathActivity);
        addActivity(cbtActivity);
        addActivity(flashcardActivity);
        const active7 = [...activityByUser.values()].filter((date) => date >= sevenDaysAgo).length;
        const active30 = [...activityByUser.values()].filter((date) => date >= thirtyDaysAgo).length;

        const completionByUser = new Map(completedPathActivity.map((row) => [String(row._id), row.completedNodes]));
        const cbtByUser = new Map(cbtActivity.map((row) => [String(row._id), row.last]));
        const flashByUser = new Map(flashcardActivity.map((row) => [String(row._id), row.last]));
        const studyPathUsers = usersWithPaths.map(({ _id, studyPaths, nodesCompleted, lastPathActivity, user }) => {
            const id = String(_id);
            const dates = [lastPathActivity, activityByUser.get(id), cbtByUser.get(id), flashByUser.get(id)].filter(Boolean).map((date) => new Date(date));
            const latest = dates.reduce((a, b) => a > b ? a : b);
            const isPaid = (user.subscriptionStatus === 'active' && user.subscriptionEnd && new Date(user.subscriptionEnd) > now) ||
                (user.role === 'teacher' && user.teacherPlan !== 'free' && user.teacherPlanEnd && new Date(user.teacherPlanEnd) > now) || user.is_paid;
            return { userId: id, name: user.name, email: user.email, studyPaths, nodesCompleted: completionByUser.get(id) ?? nodesCompleted, lastActivity: latest, plan: isPaid ? 'Paid' : 'Free' };
        }).sort((a, b) => new Date(b.lastActivity) - new Date(a.lastActivity));

        res.json({
            active: { sevenDays: active7, thirtyDays: active30, percentOfUsers: totalUsers ? Math.round(active7 / totalUsers * 1000) / 10 : 0 },
            studyPaths: { users: usersWithPaths.length, percentOfUsers: totalUsers ? Math.round(usersWithPaths.length / totalUsers * 1000) / 10 : 0, rows: studyPathUsers },
            funnel: { signedUp: totalUsers, createdStudyPath: usersWithPaths.length, tookCbt: cbtActivity.length, usedFreeLimit: freeLimitEvents.length, paid: paidCount },
            launchDate,
            cbtRecords: { total: cbtResultCount, withUserId: cbtWithUserIdCount, withoutUserId: cbtResultCount - cbtWithUserIdCount },
            studyPathCreationSummary: { createdAfter: validStudyPathCreatedAfter, createdBefore: validStudyPathCreatedBefore, groups: studyPathCreationSummary },
            studyPathFunnel: { createdAfter: validStudyPathCreatedAfter, createdBefore: validStudyPathCreatedBefore, events: studyPathFunnel }
        });
    } catch (err) {
        console.error('[Admin] Study engagement stats error:', err.message);
        res.status(500).json({ error: 'Failed to load study engagement stats' });
    }
};

export const getActivityFeed = async (req, res) => {
    try {
        const limit = Math.min(50, Math.max(5, parseInt(req.query.limit, 10) || 20));
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const pool = 120;

        const [recentUsers, recentPayments, recentCbtResults] = await Promise.all([
            User.find()
                .sort({ createdAt: -1 })
                .limit(pool)
                .select('name email subscriptionPlan subscriptionStatus createdAt')
                .lean(),
            Transaction.find({ status: 'success' })
                .sort({ createdAt: -1 })
                .limit(pool)
                .populate('userId', 'name email')
                .lean(),
            CBTResult.find()
                .sort({ takenAt: -1, createdAt: -1 })
                .limit(pool)
                .populate('studentId', 'name email')
                .lean()
        ]);

        const feed = [
            ...recentUsers.map((u) => ({
                type: 'signup',
                time: u.createdAt,
                message: `${u.name || u.email} signed up`,
                plan: u.subscriptionPlan,
                icon: '👤'
            })),
            ...recentPayments.map((t) => {
                const email = t.userId?.email || 'Unknown';
                // amount is stored in naira (not kobo) — do NOT divide by 100
                const naira = t.amount != null ? Number(t.amount).toLocaleString('en-NG') : '0';
                return {
                    type: 'payment',
                    time: t.createdAt,
                    message: `${email} — ₦${naira} (${t.plan})`,
                    status: t.status,
                    icon: '💰'
                };
            }),
            ...recentCbtResults.map((r) => {
                const email = r.studentId?.email || r.studentId?.name || 'Unknown user';
                const total = Number(r.totalQuestions) || 0;
                const accuracy = Number.isFinite(Number(r.accuracy)) ? `${Math.round(Number(r.accuracy))}%` : '—';
                return {
                    type: 'cbt',
                    time: r.takenAt || r.createdAt,
                    message: `${email} — ${r.subject || 'CBT'} (${r.examType || 'CBT'}) · ${accuracy} · ${total}Q`,
                    status: 'completed',
                    icon: '📝'
                };
            })
        ].sort((a, b) => new Date(b.time) - new Date(a.time));

        const slice = feed.slice(offset, offset + limit);
        res.json({
            feed: slice,
            total: feed.length,
            hasMore: offset + limit < feed.length
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

export const adminQuickAction = async (req, res) => {
    try {
        const { action, userId, data } = req.body;

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ success: false, error: 'Invalid user id' });
        }

        if (action === 'ban_user') {
            await User.findByIdAndUpdate(userId, { banned: true });
            return res.json({ success: true, message: 'User banned' });
        }
        if (action === 'unban_user') {
            await User.findByIdAndUpdate(userId, { banned: false });
            return res.json({ success: true, message: 'User unbanned' });
        }
        if (action === 'give_free_access') {
            const planKey = ADMIN_GRANT_PLANS.includes(data?.plan) ? data.plan : 'monthly';
            const planConfig = PLANS[planKey];
            const defaultDays = planConfig?.durationDays || 30;
            const days = Math.max(1, parseInt(data?.days, 10) || defaultDays);
            const start = new Date();
            const end = new Date(start);
            end.setDate(end.getDate() + days);

            await User.findByIdAndUpdate(userId, {
                subscriptionStatus: 'active',
                subscriptionPlan: planKey,
                subscriptionStart: start,
                subscriptionEnd: end,
                aiUsageCount: 0,
                aiUsageLimit: planConfig.aiLimit,
                flashcardUsageCount: 0,
                flashcardUsageLimit: planConfig.flashcardLimit,
                noteUsageCount: 0,
                noteUsageLimit: 999999,
                quizUsageCount: 0,
                quizUsageLimit: 999999,
            });
            return res.json({
                success: true,
                message: `Free ${planKey} access given for ${days} day${days === 1 ? '' : 's'}`
            });
        }
        if (action === 'revoke_gifted_access') {
            const freeConfig = PLANS.free;
            const updated = await User.findByIdAndUpdate(
                userId,
                {
                    $set: {
                        subscriptionStatus: 'free',
                        subscriptionPlan: null,
                        subscriptionStart: null,
                        subscriptionEnd: null,
                        aiUsageCount: 0,
                        aiUsageLimit: freeConfig.aiLimit,
                        flashcardUsageCount: 0,
                        flashcardUsageLimit: freeConfig.flashcardLimit,
                        noteUsageCount: 0,
                        noteUsageLimit: 3,
                        quizUsageCount: 0,
                        quizUsageLimit: 3,
                    }
                },
                { new: true }
            );
            if (!updated) {
                return res.status(404).json({ success: false, error: 'User not found' });
            }
            return res.json({
                success: true,
                message: 'Student plan access removed; user is on the free tier'
            });
        }
        if (action === 'reset_password') {
            return res.json({
                success: true,
                message: 'Send password reset from Firebase console'
            });
        }

        res.status(400).json({ success: false, error: 'Unknown action' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
};

export const exportUsersCSV = async (req, res) => {
    try {
        const users = await User.find()
            .select('name email subscriptionStatus subscriptionPlan createdAt phoneNumber teacherPlan role lastSeen')
            .sort({ createdAt: -1 })
            .lean();

        const rows = [
            ['Name', 'Email', 'Phone', 'Plan', 'Status', 'Teacher Plan', 'Role', 'Joined', 'Last seen'].map(csvEscape).join(','),
            ...users.map((u) =>
                [
                    csvEscape(u.name || ''),
                    csvEscape(u.email || ''),
                    csvEscape(u.phoneNumber || ''),
                    csvEscape(u.subscriptionPlan || 'free'),
                    csvEscape(u.subscriptionStatus || ''),
                    csvEscape(u.teacherPlan || 'none'),
                    csvEscape(u.role || 'student'),
                    csvEscape(new Date(u.createdAt).toLocaleDateString('en-NG')),
                    csvEscape(u.lastSeen ? new Date(u.lastSeen).toLocaleDateString('en-NG') : '')
                ].join(',')
            )
        ].join('\n');

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename=studyhelp_users.csv');
        res.send(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
};

export const getPaymentHistory = async (req, res) => {
    try {
        const page   = Math.max(1, parseInt(req.query.page,   10) || 1);
        const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const search = (req.query.search || '').trim();
        const plan   = (req.query.plan   || '').trim();
        const status = (req.query.status || 'success').trim();
        const sort   = req.query.sort === 'oldest' ? 1 : -1;

        // Build filter
        const filter = {};
        if (['pending', 'success', 'failed', 'all'].includes(status) && status !== 'all') {
            filter.status = status;
        }
        if (['daily', 'weekly', 'monthly', 'addon'].includes(plan)) {
            filter.plan = plan;
        }

        // If searching by name/email we need a join — do it via population + manual filter
        let transactions;
        let total;

        if (search) {
            // Fetch more then filter in JS (search is rare, keep it simple)
            const all = await Transaction.find(filter)
                .sort({ createdAt: sort })
                .populate('userId', 'name email')
                .lean();

            const q = search.toLowerCase();
            const filtered = all.filter((t) => {
                const u = t.userId;
                if (!u) return false;
                return (
                    (u.email || '').toLowerCase().includes(q) ||
                    (u.name  || '').toLowerCase().includes(q)
                );
            });

            total = filtered.length;
            transactions = filtered.slice((page - 1) * limit, page * limit);
        } else {
            [transactions, total] = await Promise.all([
                Transaction.find(filter)
                    .sort({ createdAt: sort })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .populate('userId', 'name email')
                    .lean(),
                Transaction.countDocuments(filter)
            ]);
        }

        res.json({
            success: true,
            transactions,
            total,
            page,
            pages: Math.max(1, Math.ceil(total / limit))
        });
    } catch (err) {
        console.error('[Admin] getPaymentHistory error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const getPWAUsers = async (req, res) => {
    try {
        const page  = Math.max(1, parseInt(req.query.page,  10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));
        const search = (req.query.search || '').trim();
        const plan   = (req.query.plan   || '').trim();
        const sort   = (req.query.sort   || 'newest').trim();

        const conditions = [{ isPWA: true }];

        if (search) {
            conditions.push({
                $or: [
                    { email: { $regex: search, $options: 'i' } },
                    { name:  { $regex: search, $options: 'i' } }
                ]
            });
        }

        if (plan === 'free') {
            conditions.push({
                $or: [
                    { subscriptionStatus: { $ne: 'active' } },
                    { subscriptionPlan: null }
                ]
            });
        } else if (['daily', 'weekly', 'monthly'].includes(plan)) {
            conditions.push({ subscriptionPlan: plan, subscriptionStatus: 'active' });
        } else if (plan === 'teacher') {
            conditions.push({ role: 'teacher' });
        }

        const filter  = { $and: conditions };
        const sortObj =
            sort === 'oldest' ? { createdAt:  1 } :
            sort === 'name'   ? { name:       1 } :
                                { createdAt: -1 };

        const [users, total] = await Promise.all([
            User.find(filter)
                .sort(sortObj)
                .skip((page - 1) * limit)
                .limit(limit)
                .select('name email subscriptionStatus subscriptionPlan subscriptionEnd createdAt lastSeen role isPWA isVerified banned avatar')
                .lean(),
            User.countDocuments(filter)
        ]);

        res.json({
            success: true,
            users,
            total,
            page,
            pages: Math.max(1, Math.ceil(total / limit))
        });
    } catch (err) {
        console.error('[Admin] getPWAUsers error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
};

export const getPaywallEvents = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
        const skip = (page - 1) * limit;

        const [events, totalCount, dailyStats, hottestLeads] = await Promise.all([
            // 1. Paginated raw events
            PaywallEvent.find()
                .sort({ timestamp: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),

            // 2. Total count
            PaywallEvent.countDocuments(),

            // 3. Daily counts (last 30 days)
            PaywallEvent.aggregate([
                {
                    $match: {
                        timestamp: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) }
                    }
                },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { _id: 1 } }
            ]),

            // 4. Hottest leads (users who hit paywall more than once)
            PaywallEvent.aggregate([
                {
                    $group: {
                        _id: '$userEmail',
                        userId: { $first: '$userId' },
                        hitCount: { $sum: 1 },
                        lastHit: { $max: '$timestamp' },
                        actions: { $addToSet: '$action' }
                    }
                },
                { $match: { hitCount: { $gt: 1 } } },
                { $sort: { hitCount: -1 } },
                { $limit: 20 }
            ])
        ]);

        res.json({
            success: true,
            data: {
                events,
                totalCount,
                dailyStats,
                hottestLeads,
                pagination: {
                    page,
                    limit,
                    totalPages: Math.ceil(totalCount / limit)
                }
            }
        });
    } catch (error) {
        console.error('[Admin] getPaywallEvents error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};
