/**
 * 全场景智能克隆：简单场景用 JSON 序列化（高效），复杂场景用深度克隆（全兼容）
 * @param target 待克隆的目标对象/值
 * @returns 完全独立的克隆体（类型与原目标一致）
 */
export function cloneObj(target) {
    // 1. 基础类型直接返回（值类型无引用问题）
    if (typeof target !== 'object' || target === null) {
        return target;
    }

    // 2. 快速检测：如果是简单数组/对象且没有特殊属性，尝试快速克隆
    const quickCheck = quickSimplicityCheck(target);
    if (quickCheck.isSimple && !quickCheck.hasCycle) {
        try {
            return safeJSONClone(target);
        } catch (e) {
            // JSON序列化失败，回退到深度克隆
        }
    }

    // 3. 复杂场景：优化后的深度克隆（处理循环引用、特殊类型）
    const cache = new WeakMap(); // 缓存已克隆对象，解决循环引用
    return deepCloneComplex(target, cache);
}

/**
 * 快速简单性检测（只做表层检查，不深度遍历）
 */
function quickSimplicityCheck(target) {
    const result = { isSimple: true, hasCycle: false };
    const visited = new WeakSet();

    const stack = [target];
    visited.add(target);

    while (stack.length > 0 && result.isSimple) {
        const obj = stack.pop();

        // 检查特殊类型
        if (
            obj instanceof Date ||
            obj instanceof RegExp ||
            obj instanceof Map ||
            obj instanceof Set ||
            obj instanceof ArrayBuffer ||
            ArrayBuffer.isView(obj) ||
            obj instanceof Error ||
            typeof obj === 'function' ||
            typeof obj === 'symbol' ||
            typeof obj === 'bigint'
        ) {
            result.isSimple = false;
            break;
        }

        // 检查属性
        const keys = Object.keys(obj);
        for (const key of keys) {
            const val = obj[key];

            if (val && typeof val === 'object') {
                if (visited.has(val)) {
                    result.hasCycle = true;
                    result.isSimple = false;
                    break;
                }
                visited.add(val);
                stack.push(val);
            }
        }
    }

    return result;
}

/**
 * 安全的JSON克隆（处理特殊数字）
 */
function safeJSONClone(target) {
    const specialNumberTokens = new Map();
    let tokenCounter = 0;

    const getToken = (value) => {
        const token = `__SPECIAL_NUMBER_${tokenCounter++}__`;
        specialNumberTokens.set(token, value);
        return token;
    };

    // 序列化
    const serialized = JSON.stringify(target, (key, value) => {
        if (typeof value === 'number') {
            if (Number.isNaN(value)) return getToken('NaN');
            if (value === Infinity) return getToken('Infinity');
            if (value === -Infinity) return getToken('-Infinity');
        }
        return value;
    });

    // 反序列化
    return JSON.parse(serialized, (key, value) => {
        if (typeof value === 'string' && specialNumberTokens.has(value)) {
            const token = specialNumberTokens.get(value);
            if (token === 'NaN') return NaN;
            if (token === 'Infinity') return Infinity;
            if (token === '-Infinity') return -Infinity;
        }
        return value;
    });
}

/**
 * 深度克隆复杂对象
 */
function deepCloneComplex(target, cache) {
    // 1. 基本类型（包括Symbol和BigInt）
    if (typeof target !== 'object' && typeof target !== 'function') {
        return target;
    }

    // 2. null
    if (target === null) {
        return null;
    }

    // 3. 循环引用检查
    if (cache.has(target)) {
        return cache.get(target);
    }

    // 4. 处理函数
    if (typeof target === 'function') {
        return cloneFunction(target, cache);
    }

    // 5. 处理特殊内置对象
    const specialClone = cloneSpecialObject(target, cache);
    if (specialClone !== undefined) {
        return specialClone;
    }

    // 6. 处理数组/普通对象
    let clone;
    if (Array.isArray(target)) {
        clone = [];
        cache.set(target, clone);

        // 稀疏数组保持稀疏性
        for (let i = 0; i < target.length; i++) {
            if (i in target) {
                clone[i] = deepCloneComplex(target[i], cache);
            }
        }
    } else {
        // 保持原型链
        clone = Object.create(Object.getPrototypeOf(target));
        cache.set(target, clone);

        // 克隆所有自身属性（包括Symbol）
        const descriptors = Object.getOwnPropertyDescriptors(target);
        for (const [key, descriptor] of Object.entries(descriptors)) {
            if (descriptor.value !== undefined) {
                // 数据属性
                descriptor.value = deepCloneComplex(descriptor.value, cache);
            } else if (descriptor.get || descriptor.set) {
                // 访问器属性 - 注意：这里无法克隆函数上下文
                // 简单处理：保持原访问器（共享函数）
            }

            try {
                Object.defineProperty(clone, key, descriptor);
            } catch (e) {
                // 无法定义的属性（如某些内置只读属性）
            }
        }

        // 单独处理Symbol属性
        const symbolKeys = Object.getOwnPropertySymbols(target);
        for (const sym of symbolKeys) {
            try {
                const descriptor = Object.getOwnPropertyDescriptor(target, sym);
                if (descriptor.value !== undefined) {
                    descriptor.value = deepCloneComplex(descriptor.value, cache);
                    Object.defineProperty(clone, sym, descriptor);
                }
            } catch (e) {
                // 忽略无法复制的Symbol属性
            }
        }
    }

    return clone;
}

/**
 * 克隆函数（尽可能复制）
 */
function cloneFunction(func, cache) {
    // 箭头函数、内置函数：无法克隆，返回原函数
    if (!func.prototype ||
        func.name.startsWith('bound ') ||
        Function.prototype.toString.call(func) === 'function () { [native code] }') {
        cache.set(func, func);
        return func;
    }

    try {
        // 尝试通过Function构造函数克隆
        const funcString = func.toString();
        let clone;

        if (funcString.startsWith('class')) {
            // ES6类 - 只能浅克隆
            clone = eval(`(${funcString})`);
        } else {
            // 普通函数
            const body = funcString.match(/^[^{]+{([\s\S]*)}$/)?.[1];
            const paramStr = funcString.match(/^[^(]*(([^)]*))/)?.[1] || '';

            clone = new Function(...paramStr.split(','), body);
        }

        // 复制属性
        const props = Object.getOwnPropertyDescriptors(func);
        for (const [key, descriptor] of Object.entries(props)) {
            try {
                Object.defineProperty(clone, key, descriptor);
            } catch (e) {
                // 忽略无法复制的属性
            }
        }

        // 设置正确的原型链
        Object.setPrototypeOf(clone, Object.getPrototypeOf(func));

        cache.set(func, clone);
        return clone;
    } catch (e) {
        // 克隆失败，返回原函数
        cache.set(func, func);
        return func;
    }
}

/**
 * 克隆特殊内置对象
 */
function cloneSpecialObject(target, cache) {
    // Date
    if (target instanceof Date) {
        const clone = new Date(target.getTime());
        cache.set(target, clone);
        return clone;
    }

    // RegExp
    if (target instanceof RegExp) {
        const clone = new RegExp(target.source, target.flags);
        cache.set(target, clone);
        return clone;
    }

    // Map
    if (target instanceof Map) {
        const clone = new Map();
        cache.set(target, clone);
        target.forEach((value, key) => {
            clone.set(
                deepCloneComplex(key, cache),
                deepCloneComplex(value, cache)
            );
        });
        return clone;
    }

    // Set
    if (target instanceof Set) {
        const clone = new Set();
        cache.set(target, clone);
        target.forEach(value => {
            clone.add(deepCloneComplex(value, cache));
        });
        return clone;
    }

    // ArrayBuffer
    if (target instanceof ArrayBuffer) {
        const clone = target.slice(0);
        cache.set(target, clone);
        return clone;
    }

    // TypedArray
    if (ArrayBuffer.isView(target)) {
        const bufferClone = deepCloneComplex(target.buffer, cache);
        const Constructor = target.constructor;
        const clone = new Constructor(
            bufferClone,
            target.byteOffset,
            target.byteLength
        );
        cache.set(target, clone);
        return clone;
    }

    // Error对象
    if (target instanceof Error) {
        const Constructor = target.constructor;
        const clone = new Constructor(target.message);
        clone.stack = target.stack;
        clone.name = target.name;

        // 复制其他属性
        const props = Object.getOwnPropertyDescriptors(target);
        for (const [key, descriptor] of Object.entries(props)) {
            if (!['message', 'stack', 'name'].includes(key)) {
                try {
                    if (descriptor.value !== undefined) {
                        descriptor.value = deepCloneComplex(descriptor.value, cache);
                    }
                    Object.defineProperty(clone, key, descriptor);
                } catch (e) {
                    // 忽略无法复制的属性
                }
            }
        }

        cache.set(target, clone);
        return clone;
    }

    // URL
    if (target instanceof URL) {
        const clone = new URL(target.href);
        cache.set(target, clone);
        return clone;
    }

    // 未处理的特殊对象
    return undefined;
}
