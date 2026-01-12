/**
 * 异步任务互斥锁工具
 * 需求：防抖节流不能防止api接口长时间未返回。如果用户等待一小段时候后重新点击提交，会导致重新触发请求；
 * 解决思路：用互斥锁思路处理异步任务锁定，通过name进行异步任务锁定，防止重入。
 * 核心能力：防止异步任务未完成时重复执行、超时控制、任务取消、资源自动清理
 * 支持：队列机制、指数退避重试、原子操作、错误分类、性能监控
 * 适配平台：web+vue可使用完整功能，在uniapp的部分平台中，无法使用超时控制和任务取消功能，需要用户自行通过signal信号实现。
 */
class LockManager {
    constructor(options = {}) {
        // 存储所有锁状态
        this._lockMap = new Map();

        // 等待队列
        this._queueMap = new Map();

        // 默认配置
        this._defaults = {
            timeout: 10000,
            repeatTip: '操作中，请稍后...',
            throwRepeatError: true,
            autoCleanup: true,
            maxLockAge: 5 * 60 * 1000,
            maxQueueSize: 100,
            enableStats: true,
            tipHandler: () => { },
            ...options
        };

        // 统计信息
        this._stats = {
            totalExecutions: 0,
            successCount: 0,
            timeoutCount: 0,
            cancelCount: 0,
            repeatRejectCount: 0,
            queueFullCount: 0,
            retryCount: 0
        };

        // 定期清理过期锁和队列
        this._cleanupInterval = setInterval(() => this._cleanupExpiredLocks(), 60000);

        // 绑定方法，确保在回调中使用正确的this
        this._processNextInQueue = this._processNextInQueue.bind(this);
    }

    /**
     * 原子性地获取锁
     */
    _acquireLock(name) {
        const attemptId = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const now = Date.now();

        // 第一重检查
        const existing = this._lockMap.get(name);
        if (existing?.locked) {
            return null;
        }

        // 创建新的锁对象
        const lockItem = {
            locked: true,
            abortController: new AbortController(),
            timeoutTimer: null,
            createdAt: now,
            taskId: `${name}_${now}_${Math.random().toString(36).slice(2, 10)}`,
            attemptId: attemptId,
            waitingQueue: this._queueMap.get(name) || []
        };

        // 第二重检查（原子性保障）
        const current = this._lockMap.get(name);
        if (current?.locked) {
            return null;
        }

        // 设置锁（原子操作）
        this._lockMap.set(name, lockItem);

        // 最终验证
        const afterSet = this._lockMap.get(name);
        if (afterSet?.attemptId !== attemptId) {
            lockItem.abortController.abort();
            return null;
        }

        return lockItem;
    }

    /**
     * 将任务加入等待队列
     */
    _addToQueue(options) {
        const { name, maxQueueSize = this._defaults.maxQueueSize } = options;

        let queue = this._queueMap.get(name);
        if (!queue) {
            queue = [];
            this._queueMap.set(name, queue);
        }

        if (queue.length >= maxQueueSize) {
            this._stats.queueFullCount++;
            const error = new Error(`任务队列【${name}】已满（最大${maxQueueSize}）`);
            error.type = 'queue_full';
            error.code = 'QUEUE_FULL';
            return Promise.reject(error);
        }

        return new Promise((resolve, reject) => {
            const queueItem = {
                options,
                resolve,
                reject,
                enqueuedAt: Date.now()
            };

            queue.push(queueItem);

            if (options.timeout > 0) {
                queueItem.timeoutTimer = setTimeout(() => {
                    const index = queue.indexOf(queueItem);
                    if (index > -1) {
                        queue.splice(index, 1);
                        const error = new Error(`任务【${name}】在队列中等待超时`);
                        error.type = 'queue_timeout';
                        error.code = 'QUEUE_TIMEOUT';
                        reject(error);

                        if (queue.length === 0) {
                            this._queueMap.delete(name);
                        }
                    }
                }, options.timeout);
            }
        });
    }

    /**
     * 处理队列中的下一个任务（使用微任务）
     */
    async _processNextInQueue(name) {
        const queue = this._queueMap.get(name);
        if (!queue || queue.length === 0) {
            this._queueMap.delete(name);
            return;
        }

        // 使用微任务处理，避免 setTimeout 的延迟
        await Promise.resolve();

        const queueItem = queue.shift();

        if (queueItem.timeoutTimer) {
            clearTimeout(queueItem.timeoutTimer);
        }

        try {
            const result = await this._executeTask(queueItem.options);
            queueItem.resolve(result);
        } catch (error) {
            queueItem.reject(error);
        } finally {
            // 继续处理下一个（递归）
            if (queue.length > 0) {
                // 再次使用微任务
                Promise.resolve().then(() => this._processNextInQueue(name));
            } else {
                this._queueMap.delete(name);
            }
        }
    }

    /**
     * 执行任务核心逻辑
     */
    async _executeTask(options) {
        const {
            name,
            asyncFn,
            timeout = this._defaults.timeout,
            retryCount = 0,
            baseRetryDelay = 1000,
            maxRetryDelay = 30000,
            retryCondition = null // 自定义重试条件函数
        } = options;

        const lockItem = this._acquireLock(name);
        if (!lockItem) {
            const error = new Error(`无法获取锁【${name}】`);
            error.type = 'lock_failed';
            error.code = 'LOCK_FAILED';
            throw error;
        }

        let result;
        try {
            if (timeout > 0) {
                lockItem.timeoutTimer = setTimeout(() => {
                    const timeoutError = new Error(`任务【${name}】超时（${timeout}ms）`);
                    timeoutError.type = 'timeout';
                    timeoutError.code = 'TIMEOUT';
                    lockItem.abortController.abort(timeoutError);
                }, timeout);
            }

            result = await this._executeWithExponentialBackoff(
                () => asyncFn(lockItem.abortController.signal),
                retryCount,
                baseRetryDelay,
                maxRetryDelay,
                lockItem.abortController,
                retryCondition // 传递重试条件
            );

            return result;

        } catch (error) {
            error.lockName = name;
            error.taskId = lockItem.taskId;
            throw error;

        } finally {
            this._cleanupLock(name, lockItem, options.autoCleanup ?? this._defaults.autoCleanup);

            // 使用微任务处理下一个队列任务
            Promise.resolve().then(() => this._processNextInQueue(name));
        }
    }

    /**
     * 判断是否应该重试（支持自定义重试条件）
     */
    _shouldRetry(error, retryCondition) {
        // 不重试的错误类型
        const noRetryTypes = ['cancel', 'timeout', 'queue_full', 'queue_timeout', 'lock_failed'];
        if (noRetryTypes.includes(error.type)) {
            return false;
        }

        // 如果提供了自定义重试条件函数，使用它
        if (typeof retryCondition === 'function') {
            return retryCondition(error);
        }

        // 默认重试条件：非特定错误都重试
        return true;
    }

    /**
     * 指数退避重试执行（支持自定义重试条件）
     */
    async _executeWithExponentialBackoff(fn, maxRetries, baseDelay, maxDelay, abortController, retryCondition) {
        let lastError;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                if (abortController.signal.aborted) {
                    const cancelError = new Error('任务已被取消');
                    cancelError.type = 'cancel';
                    cancelError.code = 'CANCELLED';
                    throw cancelError;
                }

                if (attempt > 0) {
                    const delay = this._calculateExponentialBackoffDelay(
                        attempt,
                        baseDelay,
                        maxDelay
                    );

                    this._stats.retryCount++;
                    console.log(`任务重试第${attempt}次，延迟${delay}ms`);

                    await this._sleep(delay, abortController.signal);
                }

                return await fn();

            } catch (error) {
                lastError = error;

                // 使用统一的判断逻辑决定是否重试
                if (!this._shouldRetry(error, retryCondition)) {
                    throw error;
                }

                if (attempt === maxRetries) {
                    error.retryAttempts = attempt;
                    throw error;
                }
            }
        }

        throw lastError;
    }

    /**
     * 计算指数退避延迟
     */
    _calculateExponentialBackoffDelay(attempt, baseDelay, maxDelay) {
        const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
        const jitter = exponentialDelay * 0.1 * Math.random();
        return Math.min(exponentialDelay + jitter, maxDelay);
    }

    /**
     * 可中断的延时（安全的事件监听清理）
     */
    _sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal.aborted) {
                reject(new Error('等待被中断'));
                return;
            }

            const timer = setTimeout(() => {
                // 清理事件监听
                signal.removeEventListener('abort', abortHandler);
                resolve();
            }, ms);

            const abortHandler = () => {
                clearTimeout(timer);
                const error = new Error('等待被中断');
                error.type = 'cancel';
                error.code = 'SLEEP_CANCELLED';
                reject(error);
            };

            signal.addEventListener('abort', abortHandler);

            // 确保在Promise settled后清理
            const cleanup = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', abortHandler);
            };

            // 无论成功还是失败都执行清理
            this._safeFinally(() => {
                cleanup();
            }, resolve, reject);
        });
    }

    /**
     * 安全的finally执行，避免影响原始Promise
     */
    _safeFinally(cleanupFn, resolve, reject) {
        const wrappedResolve = (value) => {
            try {
                cleanupFn();
            } finally {
                resolve(value);
            }
        };

        const wrappedReject = (error) => {
            try {
                cleanupFn();
            } finally {
                reject(error);
            }
        };

        return { resolve: wrappedResolve, reject: wrappedReject };
    }

    /**
     * 清理锁资源
     */
    _cleanupLock(name, lockItem, autoCleanup) {
        if (lockItem.timeoutTimer) {
            clearTimeout(lockItem.timeoutTimer);
            lockItem.timeoutTimer = null;
        }

        if (lockItem.abortController) {
            lockItem.abortController = null;
        }

        if (autoCleanup) {
            this._lockMap.delete(name);
        } else {
            lockItem.locked = false;
            lockItem.abortController = null;
            lockItem.timeoutTimer = null;
        }
    }

    /**
     * 清理过期锁和队列
     */
    _cleanupExpiredLocks() {
        const now = Date.now();
        const maxAge = this._defaults.maxLockAge;

        // 清理过期锁
        for (const [name, lockItem] of this._lockMap.entries()) {
            if (lockItem.locked && (now - lockItem.createdAt) > maxAge) {
                console.warn(`清理过期锁【${name}】，已锁定${now - lockItem.createdAt}ms`);

                const error = new Error('锁过期自动清理');
                error.type = 'timeout';
                error.code = 'LOCK_EXPIRED';

                if (lockItem.abortController) {
                    lockItem.abortController.abort(error);
                }

                this._lockMap.delete(name);
            }
        }

        // 清理过期队列项
        for (const [name, queue] of this._queueMap.entries()) {
            const expiredItems = [];

            for (let i = 0; i < queue.length; i++) {
                const item = queue[i];
                const queueAge = now - item.enqueuedAt;
                const timeout = item.options?.timeout || 30000;
                if (queueAge > timeout) {
                    expiredItems.push(i);
                }
            }

            for (let i = expiredItems.length - 1; i >= 0; i--) {
                const index = expiredItems[i];
                const item = queue[index];

                if (item.timeoutTimer) {
                    clearTimeout(item.timeoutTimer);
                }

                const error = new Error(`任务【${name}】在队列中过期`);
                error.type = 'queue_timeout';
                error.code = 'QUEUE_TIMEOUT';
                item.reject(error);

                queue.splice(index, 1);
            }

            if (queue.length === 0) {
                this._queueMap.delete(name);
            }
        }
    }

    /**
     * 执行带锁的异步任务
     */
    async execute(options) {
        const {
            name,
            asyncFn,
            onSuccess,
            onFail,
            repeatTip = this._defaults.repeatTip,
            timeout = this._defaults.timeout,
            throwRepeatError = this._defaults.throwRepeatError,
            tipHandler = this._defaults.tipHandler, // 使用配置的默认值
            enableQueue = false,
            maxQueueSize = this._defaults.maxQueueSize,
            retryCount = 0,
            baseRetryDelay = 1000,
            maxRetryDelay = 30000,
            retryCondition = null, // 自定义重试条件
            autoCleanup = this._defaults.autoCleanup
        } = options;

        this._stats.totalExecutions++;

        try {
            const existingLock = this._lockMap.get(name);
            if (existingLock?.locked) {
                this._stats.repeatRejectCount++;

                const repeatError = new Error(repeatTip);
                repeatError.type = 'repeat';
                repeatError.code = 'LOCKED';
                repeatError.lockName = name;

                tipHandler(repeatTip);

                if (enableQueue) {
                    console.log(`任务【${name}】加入等待队列，当前队列长度：${this._queueMap.get(name)?.length || 0}`);

                    const queueOptions = {
                        ...options,
                        enableQueue: false,
                        maxQueueSize: undefined
                    };

                    const queueResult = await this._addToQueue({
                        ...queueOptions,
                        name,
                        maxQueueSize
                    });

                    onSuccess?.(queueResult);
                    return queueResult;
                } else {
                    onFail?.(repeatError);
                    if (throwRepeatError) throw repeatError;
                    return Promise.reject(repeatError);
                }
            }

            const result = await this._executeTask({
                name,
                asyncFn,
                timeout,
                retryCount,
                baseRetryDelay,
                maxRetryDelay,
                retryCondition, // 传递重试条件
                autoCleanup
            });

            this._stats.successCount++;
            onSuccess?.(result);
            return result;

        } catch (error) {
            switch (error.type) {
                case 'timeout':
                    this._stats.timeoutCount++;
                    break;
                case 'cancel':
                    this._stats.cancelCount++;
                    break;
                case 'queue_full':
                    this._stats.queueFullCount++;
                    break;
            }

            onFail?.(error);
            throw error;
        }
    }

    /**
     * 手动释放指定锁
     */
    releaseLock(name) {
        const lockItem = this._lockMap.get(name);
        if (lockItem) {
            this._cleanupLock(name, lockItem, true);
        }

        const queue = this._queueMap.get(name);
        if (queue) {
            queue.forEach(item => {
                if (item.timeoutTimer) {
                    clearTimeout(item.timeoutTimer);
                }
                const error = new Error('锁被手动释放，队列任务取消');
                error.type = 'cancel';
                error.code = 'MANUAL_RELEASE';
                item.reject(error);
            });
            this._queueMap.delete(name);
        }
    }

    /**
     * 批量释放所有锁
     */
    releaseAllLocks() {
        this._lockMap.forEach((lockItem, name) => {
            this._cleanupLock(name, lockItem, true);
        });
        this._lockMap.clear();

        this._queueMap.forEach((queue, name) => {
            queue.forEach(item => {
                if (item.timeoutTimer) {
                    clearTimeout(item.timeoutTimer);
                }
                const error = new Error('所有锁被释放，队列任务取消');
                error.type = 'cancel';
                error.code = 'ALL_RELEASED';
                item.reject(error);
            });
        });
        this._queueMap.clear();
    }

    /**
     * 取消正在执行的任务
     */
    cancelLockTask(name, reason = "用户主动取消") {
        const lockItem = this._lockMap.get(name);
        if (lockItem?.locked && lockItem.abortController) {
            const error = new Error(reason);
            error.type = 'cancel';
            error.code = 'USER_CANCEL';
            lockItem.abortController.abort(error);
            this._cleanupLock(name, lockItem, true);
            return true;
        }
        return false;
    }

    /**
     * 获取指定任务的锁状态
     */
    getLockStatus(name) {
        const lockItem = this._lockMap.get(name);
        const queue = this._queueMap.get(name);

        return {
            locked: lockItem?.locked ?? false,
            taskId: lockItem?.taskId,
            createdAt: lockItem?.createdAt,
            age: lockItem ? Date.now() - lockItem.createdAt : 0,
            hasAbortController: !!lockItem?.abortController,
            queueLength: queue?.length || 0,
            queueWaitTimes: queue?.map(item => Date.now() - item.enqueuedAt) || []
        };
    }

    /**
     * 获取统计信息
     */
    getStats() {
        return {
            ...this._stats,
            activeLocks: Array.from(this._lockMap.entries())
                .filter(([_, lock]) => lock.locked)
                .map(([name, lock]) => ({
                    name,
                    age: Date.now() - lock.createdAt,
                    taskId: lock.taskId
                })),
            waitingQueues: Array.from(this._queueMap.entries())
                .map(([name, queue]) => ({
                    name,
                    length: queue.length,
                    oldestWait: queue.length > 0 ? Date.now() - queue[0].enqueuedAt : 0
                }))
        };
    }

    /**
     * 重置统计信息
     */
    resetStats() {
        this._stats = {
            totalExecutions: 0,
            successCount: 0,
            timeoutCount: 0,
            cancelCount: 0,
            repeatRejectCount: 0,
            queueFullCount: 0,
            retryCount: 0
        };
    }

    /**
     * 销毁实例
     */
    destroy() {
        clearInterval(this._cleanupInterval);
        this.releaseAllLocks();
        this._queueMap.clear();
        this._lockMap.clear();
    }
}

// 创建锁管理器的工厂函数
export const createLockManager = (options) => new LockManager(options);

// 默认单例（无默认控制台警告）
export const defaultLockManager = new LockManager({
    tipHandler: () => { } // 明确指定空函数
});

// 带控制台警告的单例（如果需要）
export const verboseLockManager = new LockManager({
    tipHandler: console.warn
});

// 核心方法导出（使用默认单例）
export const asyncLock = (options) => defaultLockManager.execute(options);
export const releaseLock = (name) => defaultLockManager.releaseLock(name);
export const releaseAllLocks = () => defaultLockManager.releaseAllLocks();
export const cancelLockTask = (name, reason) => defaultLockManager.cancelLockTask(name, reason);
export const getLockStatus = (name) => defaultLockManager.getLockStatus(name);
export const getStats = () => defaultLockManager.getStats();
export const resetStats = () => defaultLockManager.resetStats();
export const destroyLockManager = () => defaultLockManager.destroy();

// 导出类本身
export { LockManager };

/*********************************************************************
 * 使用示例
 *********************************************************************/

/*
// 示例1：基础使用（无控制台警告）
import { asyncLock } from './asyncLock';

const submitForm = async () => {
  try {
    const result = await asyncLock({
      name: 'formSubmit',
      asyncFn: async (signal) => {
        if (signal.aborted) throw new Error('任务已被取消');
        return await api.submit(data);
      },
      timeout: 8000,
      retryCount: 2,
      baseRetryDelay: 1000,
      maxRetryDelay: 10000,
      onSuccess: (res) => console.log('提交成功:', res),
      tipHandler: (msg) => console.warn(msg) // 需要时才传入
    });
  } catch (err) {
    console.error('捕获到错误:', err);
  }
};

// 示例2：自定义重试条件
const fetchWithRetry = async () => {
  try {
    const result = await asyncLock({
      name: 'fetchData',
      asyncFn: async (signal) => {
        const response = await fetch('/api/data', { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
      },
      retryCount: 3,
      retryCondition: (error) => {
        // 只对网络错误和5xx错误重试
        return error.message.includes('Failed to fetch') || 
               error.message.includes('HTTP 5');
      },
      onFail: (error) => {
        if (!error.message.includes('HTTP 4')) {
          console.error('需要重试的错误:', error);
        }
      }
    });
  } catch (err) {
    console.error('最终失败:', err);
  }
};

// 示例3：队列处理
const processWithQueue = async () => {
  try {
    const result = await asyncLock({
      name: 'heavyProcess',
      asyncFn: async (signal) => {
        // 耗时处理
        return await heavyProcessing();
      },
      enableQueue: true,
      maxQueueSize: 10,
      timeout: 30000,
      onSuccess: (res) => {
        console.log('处理完成，结果:', res);
      }
    });
  } catch (err) {
    if (err.code === 'QUEUE_FULL') {
      alert('系统繁忙，请稍后重试');
    }
  }
};

// 示例4：使用verbose版本（需要控制台警告）
import { verboseLockManager } from './asyncLock';

const verboseTask = async () => {
  const result = await verboseLockManager.execute({
    name: 'verboseTask',
    asyncFn: async () => {
      // 任务逻辑
    },
    // 会自动输出控制台警告
  });
};

// 示例5：多个锁管理器实例（隔离环境）
import { createLockManager } from './asyncLock';

const userLockManager = createLockManager({
  maxQueueSize: 5,
  tipHandler: (msg) => Toast.warning(msg)
});

const systemLockManager = createLockManager({
  timeout: 30000,
  tipHandler: console.error
});

// 分别使用
const userTask = async () => {
  await userLockManager.execute({
    name: 'userAction',
    asyncFn: userAction
  });
};

const systemTask = async () => {
  await systemLockManager.execute({
    name: 'systemTask',
    asyncFn: systemTask
  });
};
*/