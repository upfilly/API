exports.isFunction = (x) => {
    return Object.prototype.toString.call(x) === '[object Function]';
};
exports.isArray = (x) => {
    return Object.prototype.toString.call(x) === '[object Array]';
};
exports.isDate = (x) => {
    return Object.prototype.toString.call(x) === '[object Date]';
};
exports.isObject = (x) => {
    return Object.prototype.toString.call(x) === '[object Object]';
};
exports.isValue = (x) => {
    return !this.isObject(x) && !this.isArray(x);
};
exports.compare_array_of_strings = (array1, array2) => {
    return (array1.length == array2.length) && array1.every((item) => {
        return array2.includes(item)
    });
};
exports.compare_objects = (newObj, oldObj) => {
    if (!this.isObject(newObj)) {
        return false;
    }

    const safeNew = { ...newObj };
    const safeOld = this.isObject(oldObj) ? { ...oldObj } : {};

    delete safeNew.createdAt;
    delete safeNew.updatedAt;
    delete safeNew.location;
    delete safeNew.updatedBy;
    delete safeOld.createdAt;
    delete safeOld.updatedAt;
    delete safeOld.location;
    delete safeOld.updatedBy;

    if (Object.keys(safeOld).length == 0 && Object.keys(safeNew).length > 0) {
        return safeNew;
    }

    let diff = {};
    for (const key in safeNew) {
        if (this.isValue(safeNew[key]) && safeOld[key] != safeNew[key]) {
            diff[key] = safeNew[key];
        } else if (this.isArray(safeNew[key])) {
            if (!this.isArray(safeOld[key]) || !this.compare_array_of_strings(safeNew[key], safeOld[key])) {
                diff[key] = safeNew[key];
            }
        } else if (this.isObject(safeNew[key])) {
            const nestedDiff = this.compare_objects(safeNew[key], safeOld[key]);
            if (nestedDiff) {
                diff[key] = nestedDiff;
            }
        }
    }

    if (Object.keys(diff).length > 0) {
        return diff;
    }

    return false;
};

exports.create_activity_history = async (user_id, module, type, newObj, oldObj, account_manager_id) => {
    let get_changes = await this.compare_objects(newObj, oldObj);

    if (get_changes && Object.keys(get_changes).length > 0) {
        await ActivityHistory.create({
            user_id: user_id,
            module: module,
            type: type,
            old_data: oldObj || {},
            data: get_changes,
            changed_id: newObj && newObj.id,
            account_manager_id: account_manager_id ? account_manager_id : null
        }).fetch();
    } else {
        await ActivityHistory.create({
            user_id: user_id,
            module: module,
            type: type,
            old_data: {},
            data: newObj || {},
            changed_id: newObj && newObj.id,
            account_manager_id: account_manager_id ? account_manager_id : null
        }).fetch();
    }
}