/**
 * @file utils/asyncTask.js
 * @description 并行执行异步任务队列（重试机制终极优化版）
 * 核心特性：
 * 1. 重试延迟期间可立即响应取消（无需等待延迟结束）
 * 2. 所有定时器（重试延迟/超时）自动清理，无内存泄漏
 * 3. 每次重试前检查取消状态，避免无效重试
 * 4. 记录所有重试错误（保留最后一次错误为主，附带错误列表）
 * 5. 总超时包裹整个重试过程（符合需求），重试次数/延迟可配置
 * 6. 取消/超时/重试逻辑解耦，代码结构清晰
 */

export function runParallelTasks({
    taskQueue,
    onProgress,
    onGlobalError,
    enableAbort = true
}) {
    // 初始化取消控制器
    const controller = enableAbort ? new AbortController() : null;
    const { signal } = controller || {};
    const total = taskQueue.length;
    let completed = 0;
    const taskPromises = [];

    // 空队列兜底
    if (total === 0) {
        console.warn('runParallelTasks: 任务队列为空');
        return {
            promises: taskPromises,
            abort: () => { },
            allDone: Promise.resolve([])
        };
    }

    /**
     * 带取消响应的延迟函数（核心改进：延迟期间可取消，清理定时器）
     * @param {number} delay 延迟毫秒数
     * @param {AbortSignal} signal 取消信号
     * @param {number} taskIndex 任务索引
     * @param {string} taskName 任务名称
     * @returns {Promise<void>} 延迟Promise，取消时立即reject
     */
    const delayWithCancel = (delay, signal, taskIndex, taskName) => {
        return new Promise((resolve, reject) => {
            if (delay <= 0) return resolve();

            // 检查是否已取消
            if (signal?.aborted) {
                const abortError = new Error(`任务[${taskIndex}](${taskName || '未知'})已取消，终止延迟`);
                abortError.name = 'AbortError';
                return reject(abortError);
            }

            let timeoutId;
            let abortHandler;

            // 清理函数
            const cleanup = () => {
                clearTimeout(timeoutId);
                if (abortHandler) {
                    signal?.removeEventListener('abort', abortHandler);
                }
            };

            // 延迟成功结束
            const onFinish = () => {
                cleanup();
                resolve();
            };

            // 取消处理
            abortHandler = () => {
                cleanup();
                const abortError = new Error(`任务[${taskIndex}](${taskName || '未知'})取消，中断重试延迟`);
                abortError.name = 'AbortError';
                reject(abortError);
            };

            // 设置延迟定时器
            timeoutId = setTimeout(onFinish, delay);

            // 监听取消信号
            signal?.addEventListener('abort', abortHandler);
        });
    };

    /**
     * 带重试的任务执行器（核心改进：延迟响应取消、记录所有错误、清理定时器）
     * @param {Function} asyncTask 异步任务函数
     * @param {number} retryCount 重试次数
     * @param {number} retryDelay 重试间隔
     * @param {AbortSignal} signal 取消信号
     * @param {number} taskIndex 任务索引
     * @param {string} taskName 任务名称
     * @returns {Promise<any>} 任务执行结果
     */
    const withRetry = async (asyncTask, retryCount = 0, retryDelay = 0, signal, taskIndex, taskName) => {
        const retryErrors = []; // 记录所有重试错误
        let currentRetry = 0;

        while (currentRetry <= retryCount) {
            // 每次重试前检查是否已取消（第一道防线）
            if (signal?.aborted) {
                const abortError = new Error(`任务[${taskIndex}](${taskName || '未知'})已取消，终止重试`);
                abortError.name = 'AbortError';
                abortError.retryErrors = retryErrors;
                abortError.retryCount = currentRetry;
                abortError.totalRetry = retryCount;
                throw abortError;
            }

            try {
                // 执行单次任务
                const result = await asyncTask(signal);
                // 成功则返回结果，附带重试信息
                return {
                    data: result,
                    retryCount: currentRetry,
                    totalRetry: retryCount,
                    retryErrors
                };
            } catch (error) {
                // 记录当前错误
                retryErrors.push({
                    retry: currentRetry,
                    error: error.message || String(error),
                    timestamp: new Date().toISOString()
                });

                // 重试用尽，抛出最终错误（附带所有重试错误）
                if (currentRetry >= retryCount) {
                    if (!error.retryErrors) error.retryErrors = retryErrors;
                    if (!error.retryCount) error.retryCount = currentRetry;
                    if (!error.totalRetry) error.totalRetry = retryCount;
                    throw error;
                }

                console.log(`任务[${taskIndex}](${taskName || '未知'})执行失败，将在${retryDelay}ms后重试（第${currentRetry + 1}/${retryCount}次）`, error.message);

                try {
                    // 重试延迟（支持取消）
                    await delayWithCancel(retryDelay, signal, taskIndex, taskName);
                } catch (delayError) {
                    // 延迟期间被取消，传播取消错误
                    delayError.retryErrors = retryErrors;
                    delayError.retryCount = currentRetry;
                    delayError.totalRetry = retryCount;
                    throw delayError;
                }

                currentRetry++;
            }
        }
    };

    /**
     * 带超时的任务执行器（总超时包裹整个重试过程）
     * @param {Function} taskFn 任务函数（含重试逻辑）
     * @param {number} timeout 总超时时间
     * @param {number} taskIndex 任务索引
     * @param {string} taskName 任务名称
     * @returns {Promise<any>} 任务执行结果
     */
    const withTimeout = (taskFn, timeout, taskIndex, taskName) => {
        if (!timeout || timeout <= 0) return taskFn();

        return new Promise((resolve, reject) => {
            let timeoutId;
            // 总超时Promise
            const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => {
                    const timeoutError = new Error(`任务[${taskIndex}](${taskName || '未知'})超时（${timeout}ms，含所有重试）`);
                    timeoutError.name = 'TaskTimeoutError';
                    timeoutError.taskIndex = taskIndex;
                    timeoutError.taskName = taskName;
                    reject(timeoutError);
                }, timeout);
            });

            // 竞态执行：任务（含重试） vs 总超时
            Promise.race([taskFn(), timeoutPromise])
                .then(resolve)
                .catch(reject)
                .finally(() => {
                    clearTimeout(timeoutId); // 清理超时定时器
                });
        });
    };

    // 遍历执行每个任务
    taskQueue.forEach((task, taskIndex) => {
        const {
            asyncTask,
            onSuccess,
            onError,
            taskName,
            timeout,
            retryCount = 0,
            retryDelay = 0
        } = task;

        // 执行任务：重试（带取消/延迟清理） → 总超时 → 取消
        const executeTask = () => withRetry(asyncTask, retryCount, retryDelay, signal, taskIndex, taskName);

        const taskPromise = Promise.resolve()
            .then(() => withTimeout(executeTask, timeout, taskIndex, taskName))
            // 成功处理
            .then((result) => {
                // 解构重试结果（兼容无重试的情况）
                const { data, retryCount: actualRetry, totalRetry, retryErrors } = result || {};
                return Promise.resolve(onSuccess?.(data, taskIndex))
                    .then(() => ({
                        success: true,
                        result: data,
                        taskIndex,
                        taskName,
                        isAborted: false,
                        retryCount: actualRetry || 0,
                        totalRetry: totalRetry || 0,
                        retryErrors: retryErrors || []
                    }));
            })
            // 失败处理
            .catch((error) => {
                // 处理主动取消（含重试延迟中取消）
                if (error.name === 'AbortError') {
                    console.log(`runParallelTasks: 任务[${taskIndex}](${taskName || '未知'})已取消`, error.message);
                    return {
                        success: false,
                        error,
                        taskIndex,
                        taskName,
                        isAborted: true,
                        reason: 'USER_CANCELLED',
                        retryCount: error.retryCount || 0,
                        totalRetry: error.totalRetry || 0,
                        retryErrors: error.retryErrors || []
                    };
                }

                // 处理超时/最终执行失败（重试用尽）
                return Promise.resolve()
                    .then(() => {
                        // 优先执行专属错误回调
                        if (onError) {
                            return onError(error, taskIndex);
                        }
                        // 全局错误处理（try-catch兜底）
                        try {
                            onGlobalError?.(error, taskIndex, taskName);
                        } catch (globalErr) {
                            console.error(`runParallelTasks: 全局错误处理函数执行失败`, globalErr);
                        }
                        console.error(
                            `runParallelTasks: 任务[${taskIndex}](${taskName || '未知'})最终执行失败`,
                            `已重试${error.retryCount || 0}/${error.totalRetry || 0}次`,
                            `错误列表：${JSON.stringify(error.retryErrors || [])}`,
                            error
                        );
                    })
                    .then(() => ({
                        success: false,
                        error,
                        taskIndex,
                        taskName,
                        isAborted: false,
                        reason: error.name === 'TaskTimeoutError' ? 'TIMEOUT' : 'EXECUTION_FAILED',
                        retryCount: error.retryCount || 0,
                        totalRetry: error.totalRetry || 0,
                        retryErrors: error.retryErrors || []
                    }));
            })
            // 进度更新（原子操作）
            .finally(() => {
                const currentCompleted = ++completed;
                onProgress?.(currentCompleted, total, taskIndex, taskName);
            });

        taskPromises.push(taskPromise);
    });

    // 聚合Promise：格式化所有任务结果
    const allDone = Promise.allSettled(taskPromises).then((settledResults) => {
        return settledResults.map((item) => {
            if (item.status === 'fulfilled') return item.value;
            // 兜底处理
            return {
                success: false,
                error: item.reason,
                taskIndex: -1,
                taskName: '未知任务',
                isAborted: false,
                reason: 'UNHANDLED_ERROR',
                retryCount: 0,
                totalRetry: 0,
                retryErrors: []
            };
        });
    });

    // 取消方法
    const abort = () => {
        if (controller) {
            controller.abort();
            console.log('runParallelTasks: 已触发取消所有任务');
        } else {
            console.warn('runParallelTasks: 未开启取消功能（enableAbort=false）');
        }
    };

    return {
        promises: taskPromises,
        abort,
        allDone
    };
}
